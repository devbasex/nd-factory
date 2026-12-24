import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useConversationLanguage } from "../../i18n/conversation-language.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { useTicker } from "../shared/poll.ts";
import { DockLine } from "./dock-line.tsx";
import { type RecognizerMaker, startVoice, type VoiceControl, type VoiceFailure } from "./voice-input.ts";

// 入力欄のマイクのボタンと、録音中の 1 行・使えない理由（docs/nd-factory/voice-input.md の「録音中の見た目と操作」）。
// 欄の上の 1 行のどれを出すかは message-composer.tsx が選ぶ

type Recording = {
  control: VoiceControl;
  /** 始めた時刻 */
  since: number;
};

type VoiceOptions = {
  make: RecognizerMaker;
  text: string;
  setText(text: string): void;
  box: RefObject<HTMLTextAreaElement | null>;
  online: boolean;
};

export type Voice = {
  recording: boolean;
  /** 録音中の 1 行。録音していなければ null */
  line: ReactNode;
  /** 使えない理由の 1 行。無ければ null */
  failure: ReactNode;
  /** マイクのボタン（録音中は「取り消す」） */
  mic: ReactNode;
  /** 録音中に送るボタンの代わりに出す「入力する」。録音していなければ null */
  done: ReactNode;
  /** 始めた・入れた・取り消したを読み上げで伝える */
  said: ReactNode;
  /** 欄に触れた。触れていれば、カーソルの位置へ入れる */
  touch(): void;
  /** 使えない理由を消す（送ったとき） */
  clear(): void;
};

const BARS = 5;

const elapsedOf = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

export function useVoice({ make, text, setText, box, online }: VoiceOptions): Voice {
  const { t, now: clock } = useI18n();
  const language = useConversationLanguage();
  const [recording, setRecording] = useState<Recording | null>(null);
  const [failure, setFailure] = useState<VoiceFailure | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [said, setSaid] = useState("");
  const touched = useRef(false);
  const doneButton = useRef<HTMLButtonElement>(null);
  const current = useRef<Recording | null>(null);
  current.current = recording;
  // 外れた後は、マイクを離すだけで欄に触れない
  const mounted = useRef(true);

  const placeCaret = (at: number) => {
    const field = box.current;
    if (field === null) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(at, at);
  };

  const start = () => {
    setSaid("");
    if (make === null) {
      setFailure("unsupported");
      return;
    }
    setFailure(null);
    const field = box.current;
    // 欄に触れていなければ末尾へ入れる
    const [from, to] = touched.current && field !== null ? [field.selectionStart, field.selectionEnd] : [text.length, text.length];
    const before = text;
    let heard = "";
    let over = false;
    const control = startVoice(make, language, {
      heard(words) {
        heard = words;
        setText(before.slice(0, from) + words + before.slice(to));
      },
      speaking: setSpeaking,
      ended(end) {
        over = true;
        if (!mounted.current) return;
        flushSync(() => {
          setRecording(null);
          if (end.kind === "cancelled") setText(before);
          if (end.kind === "failed") setFailure(end.reason);
        });
        if (end.kind === "cancelled") {
          setSaid(t("local.message.voice.cancelled"));
          placeCaret(to);
        } else {
          if (end.kind === "done") setSaid(t("local.message.voice.inserted", { count: [...heard].length }));
          placeCaret(from + heard.length);
        }
      },
    });
    // 始めるときに失敗したら、ended がもう呼ばれている
    if (over) return;
    flushSync(() => setRecording({ control, since: clock() }));
    setSaid(t("local.message.voice.started"));
    doneButton.current?.focus();
  };

  // 経過の時間を 1 秒ごとに描き直す
  const active = recording !== null;
  useTicker(1000, active);

  // 録音中は Esc で取り消す。応答の停止の Esc（message-composer.tsx）より先に受ける。タブが裏へ回ったら入れて、マイクを離す
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      current.current?.control.cancel();
    };
    const onHidden = () => {
      if (document.visibilityState === "hidden") current.current?.control.finish();
    };
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, [active]);
  // ほかのページへ移ったら、マイクを離す。書いた文は、書きかけの置き場に入っている
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      current.current?.control.finish();
    };
  }, []);

  const line =
    recording === null ? null : (
      <DockLine part="voice" more={<p className="nd-note">{t("local.message.voice.whereMore")}</p>}>
        <span className="nd-voice-dot" aria-hidden="true" /> <strong>{t("local.message.voice.recording", { elapsed: elapsedOf(clock() - recording.since) })}</strong>{" "}
        <span className="nd-voice-level" data-speaking={speaking} aria-hidden="true">
          {Array.from({ length: BARS }, (_, i) => (
            <i key={i} />
          ))}
        </span>{" "}
        {t("local.message.voice.where")}
      </DockLine>
    );

  const mic =
    recording === null ? (
      <Button key="voice-start" data-part="voice-start" needsConnection={!online} title={t("local.message.voice.start")} onClick={start}>
        <Icon>
          <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3" />
        </Icon>
        <span className="nd-visually-hidden">{t("local.message.voice.start")}</span>
      </Button>
    ) : (
      <Button key="voice-cancel" data-part="voice-cancel" title={t("local.message.voice.cancel")} onClick={() => recording.control.cancel()}>
        <Icon>
          <path d="M6 6l12 12M18 6L6 18" />
        </Icon>
        <span className="nd-visually-hidden">{t("local.message.voice.cancel")}</span>
      </Button>
    );

  const done =
    recording === null ? null : (
      <Button key="voice-done" ref={doneButton} data-part="voice-done" variant="primary" title={t("local.message.voice.done")} onClick={() => recording.control.finish()}>
        <Icon>
          <path d="M5 12l5 5 9-10" />
        </Icon>
        <span className="nd-visually-hidden">{t("local.message.voice.done")}</span>
      </Button>
    );

  return {
    recording: recording !== null,
    line,
    failure:
      failure === null ? null : (
        <p key={failure} className="nd-dock-text nd-error" role="alert" data-part="voice-error">
          {t(`local.message.voice.failure.${failure}`)}
        </p>
      ),
    mic,
    done,
    said: (
      <p className="nd-visually-hidden" aria-live="polite" data-part="voice-said">
        {said}
      </p>
    ),
    touch: () => {
      touched.current = true;
    },
    clear: () => setFailure(null),
  };
}
