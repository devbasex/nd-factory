import type { AgentSender } from "@nd-factory/contracts/hook-notice";
import { splitImageLines } from "@nd-factory/contracts/image-lines";
import { splitReport } from "@nd-factory/contracts/problem-report";
import type { InputOrigin } from "@nd-factory/contracts/rows/local";
import { createContext, type MouseEvent, type ReactNode, useContext, useEffect, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { CopyButton } from "../../ui/copy-button.tsx";
import { MARKS, StatusBadge } from "../../ui/status-badge.tsx";
import { TimeNote } from "../../ui/time-text.tsx";
import { commandText } from "../../transcript/subagent.ts";
import { isQuestionCall } from "../../transcript/shown.ts";
import type { AssistantBlock, DisplayUnit, ImageRef } from "../../transcript/types.ts";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { type ImageLoader, ImageView } from "./image-view.tsx";
import { MessageMarkdown, PlainMessage } from "./message-text.tsx";
import { LinkedText } from "./question-option.tsx";
import { FromSession } from "./from-session.tsx";
import { Disclosure, FoldedText, NO_SUBAGENTS, type SubagentSource, ToolCallCard, ToolGroupCard, ToolOutput } from "./tool-view.tsx";

// 表示単位 1 つの描き方（docs/nd-factory/detail/local-conversation.md の「決めたことと理由」）。会話の中身はプロンプトの注入でも書ける信頼しない入力なので、
// HTML の文字列を作らず、すべて React の要素として描く。文は文字（pre-wrap）か、構文木の許した節だけの Markdown で出す

type SourceRef = Extract<DisplayUnit, { kind: "human" }>["source"];

/** 元の行の文を Worker から受ける。行が上限で落ちていれば null（`useTranscript` が作る） */
export type SourceLoader = { load(ref: SourceRef): Promise<readonly string[] | null> };

const HUMAN_FOLD = { lines: 40, chars: Number.POSITIVE_INFINITY };
const RAW_FOLD = { lines: 20, chars: Number.POSITIVE_INFINITY };
const OUTPUT_FOLD = { lines: 20, chars: 2000 };

const TASK_NOTICE_TONES = { done: "done", failed: "failed", stopped: "stopped", progress: "neutral" } as const;

type Props = { unit: DisplayUnit; images: ImageLoader; subagents?: SubagentSource; sources?: SourceLoader };

function SourceView({ source, sources }: { source: SourceRef; sources: SourceLoader }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<readonly string[] | null | undefined>(undefined);
  useEffect(() => {
    if (!open) return;
    return untilCleanup(sources.load(source), setLines, () => setLines(null));
  }, [open, source, sources]);
  return (
    <div className="nd-source">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t("local.render.sourceShow")}
      </button>
      {open && lines === null ? <p className="nd-note">{t("local.render.sourceMissing")}</p> : null}
      {open && lines ? <FoldedText text={lines.join("\n")} limit={RAW_FOLD} variant="code" /> : null}
    </div>
  );
}

// asks は、同じ発言に問い（AskUserQuestion）があること。問いの直前の本文は、カードと同じく `ファイル名:行` のリンクも付ける（#624）
function Block({ block, images, subagents, asks }: { block: AssistantBlock; images: ImageLoader; subagents: SubagentSource; asks: boolean }) {
  const { t } = useI18n();
  switch (block.type) {
    case "text":
      return asks ? <LinkedText markdown={block.text} copyCode /> : <MessageMarkdown markdown={block.text} />;
    case "thinking":
      // 本文が空の思考は、shownUnits が流れから除く
      return (
        <Disclosure label={t("local.render.thinking")}>
          <div className="nd-plain">{block.text}</div>
        </Disclosure>
      );
    case "tool_use":
      return <ToolCallCard block={block} images={images} subagents={subagents} />;
    case "raw_block":
      return (
        <>
          <p className="nd-note">{t("local.render.rawBlock")}</p>
          <FoldedText text={block.json} limit={RAW_FOLD} variant="code" />
        </>
      );
  }
}

// 畳んで、開くと Markdown の文書を出す
function DocumentDisclosure({ label, markdown }: { label: ReactNode; markdown: string }) {
  return (
    <Disclosure label={label}>
      <MessageMarkdown markdown={markdown} />
    </Disclosure>
  );
}

// 会話の区切り（要約・中継の切り替わり）。区切りの線と 1 行を出し、中身があれば畳んで添える
function Divider({ note, label, markdown }: { note: string; label: string; markdown: string | null }) {
  return (
    <>
      <hr />
      <p className="nd-note">{note}</p>
      {markdown === null ? null : <DocumentDisclosure label={label} markdown={markdown} />}
    </>
  );
}

// コマンドの行。1 行で出し、出力は畳む
function CommandLine({ unit }: { unit: Extract<DisplayUnit, { kind: "command" }> }) {
  const { t } = useI18n();
  return (
    <>
      <FoldedText text={t("local.render.command", { name: unit.name, args: unit.args })} limit={HUMAN_FOLD} variant="plain" />
      {unit.output === null ? null : (
        <Disclosure label={t("local.render.commandOutput")}>
          <FoldedText text={unit.output} limit={OUTPUT_FOLD} variant="code" />
        </Disclosure>
      )}
    </>
  );
}

// システムの行。誤りか注意かのバッジを付けて出す
function SystemLine({ unit }: { unit: Extract<DisplayUnit, { kind: "system" }> }) {
  const error = unit.level === "error";
  return (
    <p className="nd-plain">
      <StatusBadge tone={error ? "failed" : "stopped"} labelKey={error ? "local.render.systemError" : "local.render.systemWarning"} /> {unit.text}
    </p>
  );
}

// 読めない行・知らない形の行。知らない type の行だけは畳み、ほかは見出しと元の行を出す
function RawLine({ unit }: { unit: Extract<DisplayUnit, { kind: "raw" }> }) {
  const { t } = useI18n();
  const raw = <FoldedText text={unit.text} limit={RAW_FOLD} variant="code" />;
  if (unit.reason === "unknown_type") return <Disclosure label={t("local.render.rawUnknown", { type: unit.type ?? "-" })}>{raw}</Disclosure>;
  return (
    <>
      <p className="nd-note">{unit.reason === "bad_json" ? t("local.render.rawUnreadable") : t("local.render.rawUnknown", { type: unit.type ?? "-" })}</p>
      {raw}
    </>
  );
}

// 裏の作業の行。1 行に収めて省略し、全文はマウスを重ねると読める。報告か途中の知らせがあるときだけ開ける
function TaskNotice({ unit }: { unit: Extract<DisplayUnit, { kind: "task_notice" }> }) {
  const { t } = useI18n();
  const status = t(`local.render.taskNotice.${unit.status}`);
  const line = (
    <span title={unit.summary}>
      <span aria-hidden="true">{MARKS[TASK_NOTICE_TONES[unit.status]]}</span> {unit.name === "" ? status : t("local.render.taskNotice.line", { status, name: unit.name })}
    </span>
  );
  return (
    <div className="nd-task-notice">
      {unit.body === null ? (
        <p>{line}</p>
      ) : (
        <DocumentDisclosure label={line} markdown={unit.body} />
      )}
    </div>
  );
}

// シークレットを渡した知らせ。名前を畳んだ 1 行にし、入れられなかった CLI は畳まずに出す
function SecretsNoticeLine({ unit }: { unit: Extract<DisplayUnit, { kind: "secrets_notice" }> }) {
  const { t } = useI18n();
  const missingName = (cli: string): string => {
    const failed = unit.failures?.find((failure) => failure.cli === cli);
    return failed === undefined ? cli : t("local.render.secretsNotice.failedAt", { cli, step: failed.step, code: failed.exit_code });
  };
  return (
    <>
      {unit.names.length === 0 ? null : (
        <div className="nd-task-notice">
          <Disclosure label={t("local.render.secretsNotice.given")}>
            <ul>
              {unit.names.map((name) => (
                <li key={name}>
                  <code>{name}</code>
                </li>
              ))}
            </ul>
          </Disclosure>
        </div>
      )}
      {unit.missing.length === 0 ? null : (
        <p className="nd-plain">
          <StatusBadge tone="stopped" labelKey="local.render.systemWarning" /> {t("local.render.secretsNotice.missing", { clis: unit.missing.map(missingName).join(t("local.render.toolGroupSeparator")) })}
        </p>
      )}
    </>
  );
}

// 出所ごとの、見出しに出す操作の名前（フロントのボタンの名前と同じ文言）
const ORIGIN_LABELS = { ask_conversation: "screens.approvals.actions.askConversation", secrets_given: "local.give.open", secret_transfer_plan: "screens.secretTransfer.title", github_request: "local.github.origin", machine_added: "routes.machineNew.title", secret_entry: "local.secretEntry.title", acceptance_start: "local.render.fromAgent.acceptanceStart", acceptance_drop: "local.render.fromAgent.acceptanceDrop", session_message_failed: "local.render.fromAgent.sessionMessageFailed", connector_auth: "local.render.fromAgent.connectorAuth" } as const satisfies Record<Exclude<InputOrigin, "session_message">, MessageKey>;

/** nd-factory の仕組み（エージェント）が組んだ文の見出し。人の見出しと分け、出所と、押した人がいればその呼び名を添える */
function agentHeading(t: ReturnType<typeof useI18n>["t"], origin: keyof typeof ORIGIN_LABELS | null, by: string | null): string {
  const from = origin === null ? t("local.render.fromAgent.plain") : t("local.render.fromAgent.origin", { origin: t(ORIGIN_LABELS[origin]) });
  return by === null ? from : t("local.render.fromAgent.by", { from, by });
}

function AgentNote({ agent }: { agent: AgentSender }) {
  const { t } = useI18n();
  return agent.origin === "session_message" ? <FromSession shortId={agent.session ?? null} /> : <p className="nd-note">{agentHeading(t, agent.origin, agent.by)}</p>;
}

/** Claude が Read で開いた画像を、パスから引く表。送った文の「画像 1」の印から開く */
export const ReadImagesContext = createContext<ReadonlyMap<string, ImageRef>>(new Map());

// 人の発言。フロントから送った文の後ろのパスの行は「画像 1」の印に替え、Claude が開いた画像があれば、押すと出す
function HumanMessage({ unit, images }: { unit: Extract<DisplayUnit, { kind: "human" }>; images: ImageLoader }) {
  const { t } = useI18n();
  const read = useContext(ReadImagesContext);
  const { text: sent, paths } = sentPartsOf(unit);
  const report = splitReport(sent);
  const text = report?.said ?? sent;
  return (
    <>
      {unit.fromScreen ? <p className="nd-note">{t("local.render.fromScreen")}</p> : null}
      {unit.agent === undefined ? null : <AgentNote agent={unit.agent} />}
      {text === "" && paths.length > 0 ? null : <FoldedText text={text} limit={HUMAN_FOLD} variant="plain" render={(shown) => <PlainMessage text={shown} />} />}
      {report === null ? null : (
        <Disclosure label={t("report.attached")}>
          <PlainMessage text={report.state} />
        </Disclosure>
      )}
      {paths.map((path, i) => {
        const name = t("local.message.image.name", { number: i + 1 });
        const image = path === null ? undefined : read.get(path);
        return image === undefined ? (
          <p key={i} className="nd-note">
            {name}
          </p>
        ) : (
          <ImageView key={i} image={image} images={images} name={name} />
        );
      })}
      {unit.images.map((image, i) => (
        <ImageView key={i} image={image} images={images} />
      ))}
    </>
  );
}

// 発言の文と、添えた画像のパス。まだ会話に載っていない画像のパスは null
function sentPartsOf(unit: Extract<DisplayUnit, { kind: "human" }>): { text: string; paths: readonly (string | null)[] } {
  if (unit.fromScreen !== true) return { text: unit.text, paths: [] };
  if (unit.attached !== undefined) return { text: unit.text, paths: Array.from({ length: unit.attached }, () => null) };
  return splitImageLines(unit.text);
}

type BodyProps = Required<Omit<Props, "sources">> & { sources?: SourceLoader };

// まとまり（ツールの実行・サブエージェントの会話）の中の単位。外と同じ読み手で描く
function InnerUnits({ units, images, subagents, sources }: Omit<BodyProps, "unit" | "sources"> & { units: readonly DisplayUnit[]; sources: SourceLoader | undefined }) {
  return units.map((inner) => (
    <UnitView key={inner.key} unit={inner} images={images} subagents={subagents} {...(sources ? { sources } : {})} />
  ));
}

// 会話の流れが変わった所（要約・中継の切り替わり・起こした・会話のファイルの切り替わり・抜け）の知らせ
function TurningPoint({ unit }: { unit: Extract<DisplayUnit, { kind: "compact" | "relay_switch" | "relay_prompt" | "wake" | "file_switch" | "gap" }> }): ReactNode {
  const { t } = useI18n();
  switch (unit.kind) {
    case "compact":
      return <Divider note={t("local.render.compact")} label={t("local.render.compactSummary")} markdown={unit.summary} />;
    case "relay_switch":
      return <Divider note={t("local.render.relaySwitch")} label={t("local.render.relayHandover")} markdown={unit.handover} />;
    case "relay_prompt":
      return <DocumentDisclosure label={t("local.render.relayPrompt")} markdown={unit.text} />;
    case "wake":
      return <p className="nd-note">{t("local.render.wake")}</p>;
    case "file_switch":
      return <p className="nd-note">{unit.rewritten ? t("local.render.fileRewritten") : t("local.render.fileSwitch")}</p>;
    case "gap":
      return <p className="nd-note">{unit.reason === "paused" ? t("local.render.gapPaused") : t("local.render.gapMissing")}</p>;
  }
}

function Body({ unit, images, subagents, sources }: BodyProps): ReactNode {
  const { t } = useI18n();
  switch (unit.kind) {
    case "human":
      return <HumanMessage unit={unit} images={images} />;
    case "assistant": {
      const asks = unit.asks ?? unit.blocks.some(isQuestionCall);
      return unit.blocks.map((block, i) => <Block key={i} block={block} images={images} subagents={subagents} asks={asks} />);
    }
    case "tool_group":
      return (
        <ToolGroupCard units={unit.units}>
          <InnerUnits units={unit.units} images={images} subagents={subagents} sources={sources} />
        </ToolGroupCard>
      );
    case "tool_result":
      return <ToolOutput result={unit.result} images={images} />;
    case "command":
      return <CommandLine unit={unit} />;
    case "system":
      return <SystemLine unit={unit} />;
    case "task_notice":
      return <TaskNotice unit={unit} />;
    case "secrets_notice":
      return <SecretsNoticeLine unit={unit} />;
    case "internal":
      return (
        <Disclosure label={t("local.render.internal", { count: unit.count })}>
          <FoldedText text={unit.types.join("\n")} limit={RAW_FOLD} variant="code" />
        </Disclosure>
      );
    case "sidechain":
      return (
        <Disclosure label={t("local.render.sidechain", { agentId: unit.agentId })}>
          <InnerUnits units={unit.units} images={images} subagents={subagents} sources={sources} />
        </Disclosure>
      );
    case "raw":
      return <RawLine unit={unit} />;
    default:
      return <TurningPoint unit={unit} />;
  }
}

// 時刻とメニュー（元の行）を持つ単位の、元の行の参照
function sourceOf(unit: DisplayUnit): SourceRef | null {
  return "source" in unit ? unit.source : null;
}

// 発言のコピーで写す文。応答は書かれた Markdown のまま写し、思考とツールは写さない。文の無い単位は null
function copyTextOf(unit: DisplayUnit): string | null {
  let text = "";
  if (unit.kind === "human") text = sentPartsOf(unit).text;
  else if (unit.kind === "command") text = commandText(unit);
  else if (unit.kind === "assistant") text = unit.blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");
  return text.trim() === "" ? null : text;
}

// 畳んだ 1 行だけの単位（ツールの実行・思考・内部の行・裏の作業の行・シークレットを渡した知らせ・中継が送った文）。時刻と元の行は、開いたときだけ出す
function isQuiet(unit: DisplayUnit): boolean {
  if (unit.kind === "internal" || unit.kind === "tool_group" || unit.kind === "task_notice" || unit.kind === "secrets_notice" || unit.kind === "relay_prompt") return true;
  if (unit.kind !== "assistant") return false;
  const folded = unit.blocks.map((block) => (block.type === "thinking" ? block.text !== "" : block.type === "tool_use" && !isQuestionCall(block)));
  return folded.includes(true) && unit.blocks.every((block, i) => folded[i] || block.type === "thinking");
}

// 押しても発言の操作（コピー・元の行）を開閉しない所。中の押せる要素と、文字を選んだ後の指を離した所
const PRESSABLE = "a, button, input, select, textarea, summary, label, [role='button']";
const isPlainPress = (event: MouseEvent<HTMLElement>): boolean =>
  !(event.target instanceof Element && event.target.closest(PRESSABLE) !== null) && (window.getSelection?.()?.isCollapsed ?? true);

export function UnitView({ unit, images, subagents = NO_SUBAGENTS, sources }: Props) {
  const at = "at" in unit ? unit.at : null;
  const source = sourceOf(unit);
  const copyText = copyTextOf(unit);
  const hasSource = source !== null && sources !== undefined;
  // スマートフォンの幅では、発言の操作を、発言を押したときだけ出す（ui/styles/conversation.css の「発言の操作」）。ほかの幅では、この値を見た目に使わない
  const [selected, setSelected] = useState(false);
  const hasActions = copyText !== null || hasSource;
  return (
    <div
      className="nd-unit"
      data-kind={unit.kind}
      data-quiet={isQuiet(unit)}
      data-selected={hasActions ? selected : undefined}
      onClick={
        hasActions
          ? (event) => {
              if (isPlainPress(event)) setSelected(!selected);
            }
          : undefined
      }
    >
      <div className="nd-unit-body">
        <Body unit={unit} images={images} subagents={subagents} {...(sources ? { sources } : {})} />
      </div>
      {at === null && copyText === null && !hasSource ? null : (
        <div className="nd-unit-foot">
          {at === null ? null : <TimeNote iso={at} />}
          {copyText === null ? null : <CopyButton text={copyText} labelKey="copy.message" />}
          {hasSource ? <SourceView source={source} sources={sources} /> : null}
        </div>
      )}
    </div>
  );
}
