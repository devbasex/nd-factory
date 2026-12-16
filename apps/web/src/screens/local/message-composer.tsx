import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { useDraft } from "../../ui/draft.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { checkFields } from "../shared/form.ts";
import { isDelayed } from "./message-delay.ts";
import type { LocalInput } from "./question-answer.tsx";

// 手元の会話へ文を送る欄（#401）。送った文は、終わっていないものと渡せなかったものと、最後の 1 つを、状態を添えて並べる

const STATES = {
  pending: { tone: "pending", labelKey: "local.message.pending" },
  claimed: { tone: "running", labelKey: "local.message.claimed" },
  delivered: { tone: "done", labelKey: "local.message.delivered" },
  failed: { tone: "failed", labelKey: "local.message.failed" },
} as const;

// 外から入れる下書き。変わるたびに欄へ入れて、欄へ移る。送らない。
// append は質問のカード（#624）と承認資料の「質問する」（#623）で、書きかけの後ろへ足す。replace は開始の画面（#627）で、欄の文と入れ替える
export type ComposerPreset = { text: string; count: number; mode: "append" | "replace" };

export type MessageComposerProps = {
  inputs: readonly LocalInput[];
  online: boolean;
  busy: boolean;
  // 会話が処理の途中。今送った文は、その処理が終わるまで渡らない
  working: boolean;
  // 渡す先が動いていない。欄を出さず、送った文の結果だけを並べる
  stopped: boolean;
  // 今の時刻と、渡っていない文に出す理由
  now: number;
  delayReason: MessageKey;
  // 端末が選択画面の答えを待っている。画面からは答えられない
  terminalWaiting: boolean;
  preset?: ComposerPreset | null;
  /** 送る。確定したら onSent を呼ぶ */
  send(text: string, onSent: () => void): void;
  withdraw(inputId: string): void;
  // 狭い幅の補助パネルが、欄を覆っている。覆っている間は欄へ移れないので、閉じた後に移る
  covered?: boolean;
  // 欄のすぐ下に出す、セッションの状態の 1 行
  statusLine?: ReactNode;
};

export function MessageComposer({ inputs, online, busy, working, stopped, now, delayReason, terminalWaiting, preset = null, send, withdraw, covered = false, statusLine = null }: MessageComposerProps) {
  const { t } = useI18n();
  const id = useId();
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const [error, setError] = useState<MessageKey | null>(null);
  useDraft(text);
  const focused = useRef<{ text: string; count: number } | null>(null);
  // append では書きかけの文を消さずに、その後ろへ足す
  useEffect(() => {
    if (preset !== null) setText((last) => (preset.mode === "replace" || last.trim() === "" ? preset.text : `${last}\n${preset.text}`));
  }, [preset]);
  useEffect(() => {
    if (preset === null || covered || focused.current === preset) return;
    focused.current = preset;
    box.current?.focus({ preventScroll: true });
  }, [preset, covered]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Enter はボタンを通らないので、押せない間はここで止める
    if (!online || busy) return;
    // 空でない 1 つの文が外れるのは、長さの上限だけ
    const invalid = text.trim() === "" ? "local.message.required" : checkFields("local_inputs.create", { question_id: null, answers: [text] }).ok ? null : "local.message.tooLong";
    setError(invalid);
    if (invalid === null) send(text, () => setText(""));
  };
  // Enter で送り、Shift+Enter は改行のままにする。変換を確定する Enter では送らない（Safari は確定の後に届くので、keyCode の 229 でも見分ける）
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) event.currentTarget.form?.requestSubmit();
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
              {!stopped && isDelayed(input, now) ? <p className="nd-note" data-part="delay">{t(delayReason)}</p> : null}
            </div>
          );
        })}
      </div>
      {stopped ? (
        <>
          <p className="nd-note">{t("local.message.stopped")}</p>
          {statusLine}
        </>
      ) : (
        <>
          {terminalWaiting ? <p className="nd-note" role="status">{t("local.message.terminalWaiting")}</p> : null}
          <div className="nd-composer-box">
            <label className="nd-visually-hidden" htmlFor={id}>
              {t("local.message.label")}
            </label>
            {/* 送っている間は書けなくする。確定すると欄を空にするので、その間に書いた文が消えるため */}
            <textarea
              ref={box}
              id={id}
              rows={2}
              value={text}
              readOnly={busy}
              placeholder={t("local.message.placeholder")}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={onKeyDown}
              aria-invalid={error !== null}
              aria-describedby={`${id}-note`}
            />
            <Button type="submit" variant="primary" needsConnection={!online} disabled={busy}>
              <svg className="nd-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 19V5M6 11l6-6 6 6" />
              </svg>
              <span className="nd-visually-hidden">{t("local.message.send")}</span>
            </Button>
          </div>
          {statusLine}
          <p className={error === null ? "nd-note" : "nd-error"} id={`${id}-note`} {...(error === null ? {} : { role: "alert" })}>
            {error === null ? `${t(working ? "local.message.queued" : "local.message.keys")} ${t("local.message.note")}` : t(error)}
          </p>
        </>
      )}
    </form>
  );
}
