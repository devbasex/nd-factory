import { type FormEvent, useId, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { useDraft } from "../../ui/draft.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { checkFields } from "../shared/form.ts";
import type { LocalInput } from "./question-answer.tsx";

// 手元の会話へ文を送る欄（#401）。送った文は、終わっていないものと渡せなかったものと、最後の 1 つを、状態を添えて並べる

const STATES = {
  pending: { tone: "pending", labelKey: "local.message.pending" },
  claimed: { tone: "running", labelKey: "local.message.claimed" },
  delivered: { tone: "done", labelKey: "local.message.delivered" },
  failed: { tone: "failed", labelKey: "local.message.failed" },
} as const;

export type MessageComposerProps = {
  inputs: readonly LocalInput[];
  online: boolean;
  busy: boolean;
  /** 送る。確定したら onSent を呼ぶ */
  send(text: string, onSent: () => void): void;
  withdraw(inputId: string): void;
};

export function MessageComposer({ inputs, online, busy, send, withdraw }: MessageComposerProps) {
  const { t } = useI18n();
  const id = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState<MessageKey | null>(null);
  useDraft(text);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // 空でない 1 つの文が外れるのは、長さの上限だけ
    const invalid = text.trim() === "" ? "local.message.required" : checkFields("local_inputs.create", { question_id: null, answers: [text] }).ok ? null : "local.message.tooLong";
    setError(invalid);
    if (invalid === null) send(text, () => setText(""));
  };
  const messages = inputs.filter((input) => input.question_id === null);
  return (
    <form className="nd-composer" onSubmit={submit} noValidate>
      <div className="nd-sent-messages">
        {messages.map((input, i) => {
          if (input.state === "withdrawn" || (input.state === "delivered" && i < messages.length - 1)) return null;
          return (
            <div key={input.input_id} data-message={input.state}>
              <p className="nd-plain">{input.answers.join("\n")}</p>
              <p>
                <StatusBadge {...STATES[input.state]} />
                {input.state === "pending" ? (
                  <Button needsConnection={!online} disabled={busy} onClick={() => withdraw(input.input_id)}>
                    {t("local.message.withdraw")}
                  </Button>
                ) : null}
              </p>
            </div>
          );
        })}
      </div>
      <div className="nd-field">
        <label htmlFor={id}>{t("local.message.label")}</label>
        <textarea id={id} value={text} onChange={(event) => setText(event.target.value)} aria-invalid={error !== null} aria-describedby={`${id}-note`} />
        <span className={error === null ? "nd-note" : "nd-error"} id={`${id}-note`} {...(error === null ? {} : { role: "alert" })}>
          {t(error ?? "local.message.note")}
        </span>
      </div>
      <Button type="submit" variant="primary" needsConnection={!online} disabled={busy}>
        {t("local.message.send")}
      </Button>
    </form>
  );
}
