import type { ConversationLanguage } from "@nd-factory/contracts/values";
import { createLogger, type Logger } from "@nd-factory/core/log";

// 会話の入力欄の音声入力（docs/nd-factory/voice-input.md）。ブラウザーの音声認識（Web Speech API）を始め・入れ・取り消す。
// 認識はインタフェースの裏に置き、テストと e2e で作り物に替える。nd-factory は音声を受け取らず、録音の口（MediaRecorder）も使わない。
// 聞き取った文字はログに出さない。失敗は、ブラウザーが返した種類だけを書く

/** 対話の言語を、認識に渡す言語の名前（BCP 47）へ写す。言語を足すときはこの 1 行を足す */
const RECOGNITION_LANGUAGES: Record<ConversationLanguage, string> = {
  ja: "ja-JP",
  en: "en-US",
  "zh-Hans": "zh-CN",
  "zh-Hant": "zh-TW",
  ko: "ko-KR",
  es: "es-ES",
  fr: "fr-FR",
  de: "de-DE",
};

/** 音声入力を使えない理由。フロントは理由ごとに、次にすることを添えた文を出す */
export type VoiceFailure = "unsupported" | "not-allowed" | "service-not-allowed" | "audio-capture" | "offline" | "no-speech" | "language-not-supported" | "failed";

/** 認識の口のうち、ここで使うもの */
export type Recognizer = Pick<SpeechRecognition, "lang" | "continuous" | "interimResults" | "start" | "abort" | "onresult" | "onerror" | "onend" | "onspeechstart" | "onspeechend">;

/** 認識を作る。ブラウザーが対応しなければ null */
export type RecognizerMaker = (() => Recognizer) | null;

type SpeechScope = { SpeechRecognition?: new () => SpeechRecognition; webkitSpeechRecognition?: new () => SpeechRecognition };

/** ブラウザーの認識。Chrome と Safari は接頭辞つきの名前でだけ持つことがある */
export function browserRecognizer(scope: SpeechScope = globalThis as SpeechScope): RecognizerMaker {
  const Recognition = scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
  return Recognition === undefined ? null : () => new Recognition();
}

// ブラウザーが返す失敗の種類から、フロントに出す理由へ。network はつながりが切れたときに返る
const FAILURES: Partial<Record<SpeechRecognitionErrorCode, VoiceFailure>> = {
  "not-allowed": "not-allowed",
  "service-not-allowed": "service-not-allowed",
  "audio-capture": "audio-capture",
  network: "offline",
  "no-speech": "no-speech",
  "language-not-supported": "language-not-supported",
};

/**
 * 録音の終わり方。failed でも、そこまでに聞き取った文字は欄に残す
 * @internal
 */
export type VoiceEnd = { kind: "done" } | { kind: "cancelled" } | { kind: "failed"; reason: VoiceFailure };

export type VoiceHandlers = {
  /** 聞き取った文字の全体（確かな文字と途中の文字）。変わるたびに呼ぶ */
  heard(text: string): void;
  /** 声が聞こえている間は真。声の大きさの棒を動かす */
  speaking(on: boolean): void;
  /** 終わった。1 度だけ呼ぶ */
  ended(end: VoiceEnd): void;
};

export type VoiceControl = {
  /** 入れる。そこまでの文字を残して止める */
  finish(): void;
  /** 取り消す。止めて、欄を録音の前に戻させる */
  cancel(): void;
};

const voiceLog = createLogger({ request_id: "-", fn: "web", endpoint: "web" });

/**
 * 認識を始める。止めるときは abort でマイクをすぐ離し、欄に出していた文字をそのまま使う（stop は最後の文字を待つ間マイクを持ち続ける）。
 * ブラウザーが自分で認識を終えたとき（黙った・長すぎた）は、入れると同じにする
 */
export function startVoice(make: () => Recognizer, language: ConversationLanguage, handlers: VoiceHandlers, log: Logger = voiceLog): VoiceControl {
  const recognition = make();
  let over = false;
  const end = (result: VoiceEnd) => {
    if (over) return;
    over = true;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
    recognition.onspeechstart = null;
    recognition.onspeechend = null;
    recognition.abort();
    handlers.speaking(false);
    handlers.ended(result);
  };
  recognition.lang = RECOGNITION_LANGUAGES[language];
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.onresult = (event) => {
    handlers.heard(Array.from(event.results, (result) => result[0]?.transcript ?? "").join(""));
  };
  recognition.onspeechstart = () => handlers.speaking(true);
  recognition.onspeechend = () => handlers.speaking(false);
  recognition.onerror = (event) => {
    // 取り消しで止めたときにも返る
    if (event.error === "aborted") return;
    const reason = FAILURES[event.error] ?? "failed";
    // 聞き取った文字は書かない（voice-input.md の「音声の扱い」）
    log.warn("voice input failed", { reason: event.error });
    end({ kind: "failed", reason });
  };
  recognition.onend = () => end({ kind: "done" });
  try {
    recognition.start();
  } catch {
    // 前の認識が終わりきっていないなど
    log.warn("voice input failed", { reason: "start" });
    end({ kind: "failed", reason: "failed" });
  }
  return { finish: () => end({ kind: "done" }), cancel: () => end({ kind: "cancelled" }) };
}
