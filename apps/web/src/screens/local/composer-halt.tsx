import { useEffect, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button, Icon } from "../../ui/button.tsx";
import type { LocalInput } from "./question-answer.tsx";

// 会話の入力欄（message-composer.tsx）の止めるボタンと Esc。送信の取り下げと応答の停止のどちらを起こすかを選ぶ
// （docs/nd-factory/detail/local-conversation.md の「送信の取り下げと応答の停止」）

type PutBack = (text: string, images: readonly File[]) => void;

/** 送ってから一覧に出るまでの文の取り消し。created は作成が確定したか。確定する前でも、ほかの操作を待たずに取り消せる */
export type Sending = { created: boolean; cancel(putBack: PutBack): void };

type HaltOptions = {
  stopped: boolean;
  busy: boolean;
  /** 渡す前の、最後の文 */
  waiting: LocalInput | undefined;
  sending?: Sending | null;
  cancelHanded?: (() => void) | null;
  stop: (() => void) | null;
  stopState: "stopping" | MessageKey | null;
  withdraw(inputId: string, done: MessageKey, onWithdrawn?: () => void): void;
  putBack: PutBack;
};

export type Halt = { key: "withdraw" | "stop"; labelKey: MessageKey; disabled: boolean; press(): void };

export type HaltControl = {
  /** 止めるボタンが今すること。無ければ null */
  halt: Halt | null;
  /** 取り消しと停止の様子か、止めた結果。無ければ null */
  progress: MessageKey | null;
  /** 文を会話の待ちから外してから、欄へ戻す。送り直しも人が Enter で送るので、同じ文が 2 回渡らない */
  pullBack(input: LocalInput, done: MessageKey): void;
};

export const isFromSession = (input: LocalInput): boolean => input.origin === "session_message";

export function useHalt({ stopped, busy, waiting, sending = null, cancelHanded = null, stop, stopState, withdraw, putBack }: HaltOptions): HaltControl {
  // 取り消しを頼んでから、送信か取り下げが終わるまで
  const [withdrawing, setWithdrawing] = useState(false);
  useEffect(() => {
    if (!busy) setWithdrawing(false);
  }, [busy]);
  const stopping = stopState === "stopping";
  const pullBack = (input: LocalInput, done: MessageKey) => {
    setWithdrawing(input.state === "pending");
    // 画像は取り下げると一時置き場からも消えるので、欄へは戻せない
    withdraw(input.input_id, input.images === undefined ? done : "local.message.image.notReturned", () => {
      // 別のセッションから届いた文は人の文でないので、欄へ戻さない
      putBack(isFromSession(input) ? "" : input.answers.join("\n"), []);
    });
  };
  // 渡す前の文があれば、応答の停止より先に取り消す。作成の返事を待つ間は busy でも押せる
  const haltOf = (): Halt | null => {
    if (stopped) return null;
    const withdrawal = { key: "withdraw", labelKey: "local.message.withdraw" } as const;
    const disabled = withdrawing || (busy && sending?.created !== false);
    if (sending !== null) {
      const press = () => {
        setWithdrawing(true);
        sending.cancel(putBack);
      };
      return { ...withdrawal, disabled, press };
    }
    if (waiting !== undefined) return { ...withdrawal, disabled, press: () => pullBack(waiting, "local.message.withdrawn") };
    if (cancelHanded !== null) return { ...withdrawal, disabled: busy || stopping, press: cancelHanded };
    if (stop !== null || stopping) return { key: "stop", labelKey: "local.message.stop", disabled: busy || stopping, press: () => stop?.() };
    return null;
  };
  const progressOf = (): MessageKey | null => {
    if ((busy && withdrawing) || (stopping && cancelHanded !== null)) return "local.message.withdrawing";
    return stopState === "stopping" ? "local.message.stopping" : stopState;
  };
  return { halt: haltOf(), progress: progressOf(), pullBack };
}

/**
 * Esc は、止めるボタンと同じことをする（#1163・#2374）。書きかけの文は残す。takes が偽の間は受けない。
 * window で受けるのは、document とフロントの中の部品（ダイアログ・メニュー・設定の面）が Esc を受けて閉じた後に見るため
 */
export function useEscHalt(halt: Halt | null, takes: boolean): void {
  const press = takes && halt !== null && !halt.disabled ? halt.press : null;
  useEffect(() => {
    if (press === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // 変換中の Esc・押し続け・ダイアログやメニューが受けた Esc では止めない
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
      if (document.querySelector("dialog[open]") !== null) return;
      event.preventDefault();
      press();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [press]);
}

/** 止めるボタン。hint は Esc でも止められる案内を出すか */
export function HaltButton({ id, halt, hint, online, focusField }: { id: string; halt: Halt; hint: boolean; online: boolean; focusField: () => void }) {
  const { t } = useI18n();
  return (
    <div className="nd-halt">
      {hint ? (
        <span className="nd-note" id={`${id}-esc`}>
          {t("local.message.escHint")}
        </span>
      ) : null}
      {/* 取り消しと停止で key を分け、押している間に替わったら、離しても次の操作を押したことにしない */}
      <Button
        key={halt.key}
        needsConnection={!online}
        disabled={halt.disabled}
        aria-describedby={hint ? `${id}-esc` : undefined}
        onClick={(event) => {
          halt.press();
          // キーボードで押したときは、押せなくなるボタンから欄へフォーカスを移す
          if (event.detail === 0) focusField();
        }}
      >
        <Icon>
          <rect x="7" y="7" width="10" height="10" rx="1" fill="currentColor" />
        </Icon>
        {t(halt.labelKey)}
      </Button>
    </div>
  );
}
