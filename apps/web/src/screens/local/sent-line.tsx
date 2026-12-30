import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey, Translator } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { type HaltControl, isFromSession } from "./composer-halt.tsx";
import { DockLine } from "./dock-line.tsx";
import { causeReasonOf, heldReasonOf, isDelayed, type WaitFacts } from "./message-delay.ts";
import type { LocalInput } from "./question-answer.tsx";

// 送った文のうち、会話に載っていないものを、入力欄の上の 1 行に出す。どれを出すかは message-composer.tsx が選ぶ

const STATES = {
  pending: { tone: "pending", labelKey: "local.message.pending" },
  claimed: { tone: "running", labelKey: "local.message.claimed" },
  delivered: { tone: "done", labelKey: "local.message.delivered" },
  failed: { tone: "failed", labelKey: "local.message.unconfirmed" },
} as const;

export type UnlandedInput = LocalInput & { state: keyof typeof STATES };

/** 会話に載っていない文。渡した文は、最後の 1 つだけを残す */
export const unlandedOf = (messages: readonly LocalInput[], landed: ReadonlySet<LocalInput>): UnlandedInput[] =>
  messages.filter((input, i): input is UnlandedInput => input.state !== "withdrawn" && !landed.has(input) && !(input.state === "delivered" && i < messages.length - 1));

/** 渡せなかった文は、届いていないと確かなときだけ、そう言い切り、何で止まったかが分かれば添える */
const stateOf = (input: UnlandedInput) =>
  input.state === "failed" && input.failure === "not_delivered" ? ({ tone: "failed", labelKey: causeReasonOf(input) ?? "local.message.failed" } as const) : STATES[input.state];

/** 1 行に出す、短い状態 */
const shortStateOf = (input: UnlandedInput) =>
  input.state === "failed" ? ({ tone: "failed", labelKey: input.failure === "not_delivered" ? "local.message.failedShort" : "local.message.unconfirmedShort" } as const) : STATES[input.state];

export type SentContext = {
  sent: readonly UnlandedInput[];
  online: boolean;
  busy: boolean;
  stopped: boolean;
  // 入力欄を出しているか。停止中でも、送ると再開できる会話では出す
  writable: boolean;
  resumable: boolean;
  runningPath: string | null;
  now: number;
  delayReason: MessageKey;
  wait: WaitFacts;
  withdraw(inputId: string, done: MessageKey): void;
  pullBack: HaltControl["pullBack"];
};

function reasonOf(input: LocalInput, { stopped, resumable, runningPath, now, delayReason, wait }: SentContext): { part: string; key: MessageKey } | null {
  const held = heldReasonOf(input, wait);
  if (held !== null) return { part: "held", key: held };
  if (stopped) return input.state === "pending" && resumable && runningPath === null ? { part: "resume-first", key: wait.block ?? "local.message.resumeFirst" } : null;
  return isDelayed(input, now) ? { part: "delay", key: delayReason } : null;
}

function SentActions({ input, context: { online, busy, stopped, writable, withdraw, pullBack } }: { input: UnlandedInput; context: SentContext }) {
  const { t } = useI18n();
  if (input.state === "failed") {
    return (
      <div className="nd-sent-actions">
        {/* 欄を出していなければ、戻す先が無い。別のセッションから届いた文は、人の文として送り直させない */}
        {!writable || isFromSession(input) ? null : (
          <Button needsConnection={!online} disabled={busy} onClick={() => pullBack(input, "local.message.returned")}>
            {t("local.message.resend")}
          </Button>
        )}
        <Button needsConnection={!online} disabled={busy} onClick={() => withdraw(input.input_id, "local.message.removed")}>
          {t("local.message.remove")}
        </Button>
      </div>
    );
  }
  return stopped && input.state === "pending" ? (
    <div className="nd-sent-actions">
      <Button needsConnection={!online} disabled={busy} onClick={() => pullBack(input, "local.message.withdrawn")}>
        {t("local.message.withdraw")}
      </Button>
    </div>
  ) : null;
}

const imagesNote = (input: LocalInput, t: Translator): ReactNode => (input.images === undefined ? null : <span className="nd-note">{t("local.message.image.count", { count: input.images.length })}</span>);

/** 開いたときに並べる、1 つの文の全文と状態と理由 */
function SentMessage({ input, context }: { input: UnlandedInput; context: SentContext }) {
  const { t } = useI18n();
  const reason = reasonOf(input, context);
  return (
    <div data-message={input.state}>
      <p className="nd-plain">{input.answers.join("\n")}</p>
      {imagesNote(input, t)}
      <p>
        <StatusBadge {...stateOf(input)} />
      </p>
      {reason === null ? null : <p className="nd-note" data-part={reason.part}>{t(reason.key)}</p>}
      <SentActions input={input} context={context} />
    </div>
  );
}

/**
 * 1 行には 1 つの文の状態だけを出し、開くと、どの文も全文と理由を添えて並べる。
 * 部品にせず DockLine を返すのは、欄の上の行がほかの DockLine に替わっても、開いたままにするため
 */
export function sentLine(input: UnlandedInput, context: SentContext, t: Translator): ReactNode {
  const reason = reasonOf(input, context);
  return (
    <DockLine
      part="sent"
      actions={<SentActions input={input} context={context} />}
      more={
        <div className="nd-sent-messages">
          {context.sent.map((each) => (
            <SentMessage key={each.input_id} input={each} context={context} />
          ))}
        </div>
      }
    >
      <StatusBadge {...(reason === null ? shortStateOf(input) : { tone: STATES[input.state].tone, labelKey: reason.key })} /> {input.answers.join(" ")} {imagesNote(input, t)}
    </DockLine>
  );
}
