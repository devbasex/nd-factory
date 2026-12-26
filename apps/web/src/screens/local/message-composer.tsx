import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import { INPUT_IMAGE_TYPES } from "@nd-factory/contracts/rows/local";
import type { SessionCommands } from "@nd-factory/contracts/session-commands";
import { type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { useDraft, useUnsaved } from "../../ui/draft.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { useVisibleHeight } from "../../ui/visible-height.ts";
import { NARROW_MEDIA, useMedia } from "../documents/media.ts";
import { SessionTabContext } from "../frame/session-tab.ts";
import { checkFields } from "../shared/form.ts";
import { AttachedElements } from "./attached-elements-view.tsx";
import { type AttachedElement, type ElementStore, messageWith, NO_ELEMENTS } from "./attached-elements.ts";
import { caretLine } from "./caret-line.ts";
import { useCommandMenu } from "./command-menu.tsx";
import { DockLine } from "./dock-line.tsx";
import { AttachedImages, useAttachments } from "./image-attachments.tsx";
import { type KeptDrafts, NO_KEPT_DRAFTS } from "./kept-draft.ts";
import { isDelayed } from "./message-delay.ts";
import { draftOf, isMessage, moveRecall, type Recall, startRecall } from "./message-history.ts";
import type { LocalInput } from "./question-answer.tsx";
import { browserRecognizer, type RecognizerMaker } from "./voice-input.ts";
import { useVoice } from "./voice-input-view.tsx";

// 手元の会話へ文を送る欄（#401）と、欄の上の 1 行（#951）、音声入力のボタン（#1605、voice-input-view.tsx）。送った文の行は会話の末尾に出す（sent-rows.ts）。欄の上には、渡せなかった文と、停止中に待っている文だけを、操作を添えて出す

const STATES = {
  pending: { tone: "pending", labelKey: "local.message.pending" },
  claimed: { tone: "running", labelKey: "local.message.claimed" },
  delivered: { tone: "done", labelKey: "local.message.delivered" },
  failed: { tone: "failed", labelKey: "local.message.unconfirmed" },
} as const;

/** 渡せなかった文は、届いていないと確かなときだけ、そう言い切る */
const stateOf = (input: LocalInput & { state: keyof typeof STATES }) =>
  input.state === "failed" && input.failure === "not_delivered" ? ({ tone: "failed", labelKey: "local.message.failed" } as const) : STATES[input.state];

/** 1 行に出す、短い状態 */
const shortStateOf = (input: LocalInput & { state: keyof typeof STATES }) =>
  input.state === "failed" ? ({ tone: "failed", labelKey: input.failure === "not_delivered" ? "local.message.failedShort" : "local.message.unconfirmedShort" } as const) : STATES[input.state];

/** 書きかけの文を消さずに、その後ろへ足す。足す文が空なら変えない */
const appendTo = (draft: string, text: string): string => (text === "" ? draft : draft.trim() === "" ? text : `${draft}\n${text}`);

// 外から入れる下書き。変わるたびに欄へ入れて、欄へ移る。送らない。
// append は質問のカード（#624）と承認資料の「質問する」（#623）で、書きかけの後ろへ足す。replace は開始のページ（#627）で、欄の文と入れ替える
export type ComposerPreset = { text: string; count: number; mode: "append" | "replace" };

/** 空の案内を出しておく時間（ミリ秒） */
const REQUIRED_SHOWN_MS = 4_000;

// 空でない 1 つの文が外れるのは、長さの上限だけ。要素は、どう直すかの文が無いと AI に伝わらないので、画像と違って文を求める
function problemOf(text: string, images: number, elements: readonly AttachedElement[]): "local.message.required" | "local.message.tooLong" | "local.message.element.tooLong" | null {
  if (text.trim() === "") return images > 0 && elements.length === 0 ? null : "local.message.required";
  if (checkFields("local_inputs.create", { question_id: null, answers: [messageWith(text, elements)] }).ok) return null;
  return elements.length === 0 ? "local.message.tooLong" : "local.message.element.tooLong";
}

export type MessageComposerProps = {
  inputs: readonly LocalInput[];
  /** 渡した文のうち、会話に載ったもの */
  landed: ReadonlySet<LocalInput>;
  /** この会話で人が送った文（古い順）。たどり始めたときに読む */
  history(): readonly string[];
  online: boolean;
  busy: boolean;
  /** この会話の nd ランタイムが画像を受け取れるか。受け取れなければ、添えるボタンを出さない */
  takesImages: boolean;
  // 会話が処理の途中。今送った文は、その処理が終わるまで渡らない
  working: boolean;
  // 渡す先が動いていない。欄を出さず、送った文の結果だけを並べる
  stopped: boolean;
  // フロントから再開できるセッションか。止まっている間の文は、再開した後に渡る
  resumable: boolean;
  // 別の PC で再開している途中か、移した後。見出しか欄の上に様子を出しているので、再開の案内を出さない
  movedAway?: boolean;
  // 同じセッションで動いている別の会話のパス。この会話は終わっているので、再開でなくそこへ案内する。無ければ null
  runningPath?: string | null;
  // 今の時刻と、渡っていない文に出す理由
  now: number;
  delayReason: MessageKey;
  preset?: ComposerPreset | null;
  /** 送る。欄は押した時点で空にするので、確定しなかったら onFailed を呼んで文を戻させる */
  // feature は、この文を送るのに使った機能
  send(text: string, images: readonly File[], onFailed: () => void, feature?: MessageFeature): void;
  /** 送ってから一覧に出るまでの文の取り消し。無ければ null。created は作成が確定したか。確定する前でも、ほかの操作を待たずに取り消せる */
  sending?: { created: boolean; cancel(putBack: (text: string, images: readonly File[]) => void): void } | null;
  /** 渡す前の文を取り下げるか、渡せなかった文を消す。確定したら done の文言を出し、onWithdrawn を呼ぶ */
  withdraw(inputId: string, done: MessageKey, onWithdrawn?: () => void): void;
  /** PC へ渡し始め、まだ会話に見えない最後の文の取り消し。無いか、nd ランタイムが受け取れなければ null */
  cancelHanded?: (() => void) | null;
  /** 許可か承認を待っている間の、答えるページの行き先。待っていなければ null */
  approvalPath: string | null;
  /** 今の応答を止める。止められる応答が無ければ null */
  stop: (() => void) | null;
  // 応答を止めている途中か、止めた結果。どちらも無ければ null
  stopState: "stopping" | MessageKey | null;
  // 狭い幅で会話の横のパネルが欄を覆っているか、会話のタブが隠れている。その間は欄へ移れないので、見えた後に移る
  covered?: boolean;
  // 欄のすぐ下に出す、セッションの状態の 1 行
  statusLine?: ReactNode;
  // 停止中の案内の横に置く「再開」のボタン。見出しが流れて見えない狭い画面でも、探さずに押せるようにする（#1135）
  resume?: ReactNode;
  // 欄の上の 1 行に、何よりも先に出すもの（操作のエラーなど）。無ければ null
  alert?: ReactNode;
  // 欄の上の 1 行に、ほかに出すものが無いときだけ出すもの（動いていることなど）
  activity?: ReactNode;
  // この会話の書きかけの置き場。欄が外れても、戻ったときに同じ文を出す（#1040）
  kept?: KeptDrafts;
  // 共有文書で選んで添えた要素（docs/nd-factory/element-pick.md）
  attached?: ElementStore;
  /** 音声入力の認識を作る。ブラウザーが対応しなければ null。e2e とテストは作り物に替える */
  recognizer?: RecognizerMaker;
  // この会話で使える命令（欄の先頭の / で出す候補）。一覧を受け取れない版の nd ランタイムの会話は null で、候補を出さない
  commands?: SessionCommands | null;
};

/** タッチの端末（指で触り、ポインターを浮かせられない）。ソフトウェアキーボードには Shift+Enter が無いので、Enter を改行にし、送るのはボタンだけにする（#1164） */
const TOUCH = "(pointer: coarse) and (hover: none)";

const isFromSession = (input: LocalInput): boolean => input.origin === "session_message";

/** 書きかけの置き場での、入力欄の名前 */
const MESSAGE_DRAFT = "message";

export function MessageComposer({ inputs, landed, history, online, busy, takesImages, working, stopped, resumable, movedAway = false, runningPath = null, now, delayReason, preset = null, send, sending = null, withdraw, cancelHanded = null, approvalPath, stop, stopState, covered = false, statusLine = null, resume = null, alert = null, activity = null, kept = NO_KEPT_DRAFTS, attached = NO_ELEMENTS, commands = null, recognizer = browserRecognizer() }: MessageComposerProps) {
  const { t } = useI18n();
  const id = useId();
  const [text, setText] = useState(() => {
    const draft = kept.read(MESSAGE_DRAFT);
    return typeof draft === "string" ? draft : "";
  });
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const attachments = useAttachments(takesImages);
  const { images } = attachments;
  const { elements } = attached;
  // 画像は端末に残さないので、添えている間は読み直しで捨てない
  useUnsaved(images.length > 0);
  const empty = text.trim() === "" && (images.length === 0 || elements.length > 0);
  useVisibleHeight();
  // 話した文字は欄に入れるだけで、送るのは人である（voice-input.md の「送り方」）
  const voice = useVoice({ make: recognizer, text, setText, box, online });
  const touch = useMedia(TOUCH);
  // スマートフォンの幅では、案内文を短くし、欄のボタンの下に潜らせない
  const narrow = useMedia(NARROW_MEDIA);
  // パネルの配置のチャットのタブ。並べた会話へ取り違えて送らないよう、空の欄にセッションの名前を出す（docs/nd-factory/panel-layout.md の「セッションのタブ」）
  const tab = useContext(SessionTabContext);
  const [error, setError] = useState<ReturnType<typeof problemOf>>(null);
  // 履歴をたどっている間だけ持つ
  const [recall, setRecall] = useState<Recall | null>(null);
  useDraft(text === "" ? draftOf(recall) : text);
  // 履歴をたどっている間は、たどる前の書きかけの文を残す。送ると空（か、たどる前の文）になり、残した文も入れ替わる
  const writing = recall === null ? text : draftOf(recall);
  useEffect(() => {
    kept.write(MESSAGE_DRAFT, writing === "" ? null : writing);
  }, [kept, writing]);
  const focused = useRef<{ text: string; count: number } | null>(null);
  // append では書きかけの文を消さずに、その後ろへ足す
  useEffect(() => {
    if (preset !== null) setText((last) => (preset.mode === "replace" ? preset.text : appendTo(last, preset.text)));
  }, [preset]);
  useEffect(() => {
    if (preset === null || covered || focused.current === preset) return;
    focused.current = preset;
    box.current?.focus({ preventScroll: true });
  }, [preset, covered]);
  useEffect(() => {
    if (error !== "local.message.required") return;
    const timer = setTimeout(() => setError(null), REQUIRED_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [error]);
  // 文が変わったら案内を消す。「長すぎる」は、上限に収まるまで残す
  useEffect(() => {
    setError((last) => {
      if (last === null || last === "local.message.required") return null;
      const left = problemOf(text, 0, elements);
      return left === "local.message.required" ? null : left;
    });
  }, [text, images, elements]);
  // 取り消しを頼んでから、送信か取り下げが終わるまで
  const [withdrawing, setWithdrawing] = useState(false);
  useEffect(() => {
    if (!busy) setWithdrawing(false);
  }, [busy]);
  // 書きかけの文は消さず、その後ろへ戻す
  const putBack = (returned: string, files: readonly File[]) => {
    if (returned.trim() !== "") setText((last) => appendTo(last, returned));
    attachments.add(files);
    box.current?.focus({ preventScroll: true });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Enter はボタンを通らないので、押せない間はここで止める
    // 録音中の Enter では送らない
    if (!online || busy || attachments.checking || voice.recording) return;
    voice.clear();
    const invalid = problemOf(text, images.length, elements);
    setError(invalid);
    if (invalid !== null) return;
    // 押した時点で欄を空にする。履歴の文を送ったときは、たどる前の書きかけの文を欄に戻す
    setText(draftOf(recall));
    setRecall(null);
    attachments.clear();
    attached.put(() => []);
    send(messageWith(text, elements), images, () => {
      putBack(text, images);
      attached.put((last) => [...elements, ...last]);
    }, elements.length > 0 ? "element_pick" : undefined);
  };
  // 文も一緒に写したとき（表計算のセルなど）は、文の貼り付けとして扱う
  const onPaste = (event: ClipboardEvent) => {
    if (event.clipboardData.files.length === 0 || event.clipboardData.getData("text/plain") !== "") return;
    event.preventDefault();
    attachments.add([...event.clipboardData.files]);
  };
  const onDragOver = (event: DragEvent) => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  };
  const onDrop = (event: DragEvent) => {
    if (event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    attachments.add([...event.dataTransfer.files]);
  };
  // 履歴を動かしたら true。カーソルは、続けて押すとさらに進む所に置く
  const recallBy = (field: HTMLTextAreaElement, by: -1 | 1): boolean => {
    if (busy || field.selectionStart !== field.selectionEnd || (by === 1 && recall === null)) return false;
    const line = caretLine(field);
    if (!(by === -1 ? line.first : line.last)) return false;
    const next = moveRecall(recall ?? startRecall(history(), text), text, by);
    if (next === null) return false;
    flushSync(() => {
      setText(next.texts[next.at] ?? "");
      // 書きかけの文へ戻ったら、たどるのを終える
      setRecall(next.at === next.texts.length - 1 ? null : next);
    });
    field.setSelectionRange(field.value.length, field.value.length);
    if (by === -1 && !caretLine(field).first) field.setSelectionRange(0, 0);
    return true;
  };
  // 選んだ命令を欄に入れ、続けて引数を書けるよう、カーソルを後ろに置く
  const menu = useCommandMenu(text, commands, (next) => {
    flushSync(() => {
      setText(next);
      setRecall(null);
    });
    box.current?.setSelectionRange(next.length, next.length);
    box.current?.focus({ preventScroll: true });
  });
  // Enter で送り、Shift+Enter と Alt+Enter は改行にする。タッチの端末では Enter を改行のまま通す。変換を確定する Enter では送らない（Safari は確定の後に届くので、keyCode の 229 でも見分ける）
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || voice.recording) return;
    // 命令の候補が開いている間は、一覧が先に受ける
    if (menu.onKeyDown(event)) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      if (recallBy(event.currentTarget, event.key === "ArrowUp" ? -1 : 1)) event.preventDefault();
      return;
    }
    if (event.key !== "Enter" || touch || (event.shiftKey && !event.altKey)) return;
    event.preventDefault();
    // Alt+Enter で改行を入れないブラウザーがある。値を書き換えると元に戻す操作が効かなくなるので、打ったのと同じ形で入れる
    if (event.altKey) document.execCommand("insertText", false, "\n");
    else if (!event.repeat) event.currentTarget.form?.requestSubmit();
  };
  // 欄に触れたままボタンやリンクを押したときは、フォーカスを欄に残す。離れると、狭い幅で隠した行が戻ってボタンが動き、押したことにならない
  const keepFocus = (event: MouseEvent) => {
    if (document.activeElement === box.current && event.target instanceof Element && event.target.closest("button, a, summary") !== null) event.preventDefault();
  };
  // シークレットを渡した知らせは人の文でないので、欄へ戻す・取り下げる文に数えない。渡せなかったことは、会話の流れの行に出る
  const messages = inputs.filter((input) => isMessage(input) && input.origin !== "secrets_given");
  const waiting = messages.findLast((input) => input.state === "pending");
  const stopping = stopState === "stopping";
  // 文を会話の待ちから外してから、欄へ戻す。送り直しも人が Enter で送るので、同じ文が 2 回渡らない
  const pullBack = (input: LocalInput, done: MessageKey) => {
    setWithdrawing(input.state === "pending");
    // 画像は取り下げると一時置き場からも消えるので、欄へは戻せない
    withdraw(input.input_id, input.images === undefined ? done : "local.message.image.notReturned", () => {
      // 別のセッションから届いた文は人の文でないので、欄へ戻さない
      putBack(isFromSession(input) ? "" : input.answers.join("\n"), []);
    });
  };
  const cancelSending = () => {
    setWithdrawing(true);
    sending?.cancel(putBack);
  };
  // 止めるボタン。渡す前の文があれば、応答の停止より先に取り消す。作成の返事を待つ間は busy でも押せる
  const cancelDisabled = withdrawing || (busy && sending?.created !== false);
  const halt = stopped
    ? null
    : sending !== null
      ? ({ key: "withdraw", labelKey: "local.message.withdraw", disabled: cancelDisabled, press: cancelSending } as const)
      : waiting !== undefined
        ? ({ key: "withdraw", labelKey: "local.message.withdraw", disabled: cancelDisabled, press: () => pullBack(waiting, "local.message.withdrawn") } as const)
        : cancelHanded !== null
          ? ({ key: "withdraw", labelKey: "local.message.withdraw", disabled: busy || stopping, press: cancelHanded } as const)
          : stop !== null || stopping
            ? ({ key: "stop", labelKey: "local.message.stop", disabled: busy || stopping, press: () => stop?.() } as const)
            : null;
  // Esc は、止めるボタンと同じことをする（#1163・#2374）。書きかけの文は残す。
  // window で受けるのは、document とフロントの中の部品（ダイアログ・メニュー・設定の面）が Esc を受けて閉じた後に見るため
  // チャットのタブを並べているときは、最後にフォーカスのあった会話だけが Esc を受け、設定のパネルにフォーカスがある間は受けない。見えない会話の応答を止めない
  const takesEsc = !voice.recording && (tab?.focused ?? true);
  const escPress = online && takesEsc && halt !== null && !halt.disabled ? halt.press : null;
  useEffect(() => {
    if (escPress === null) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      // 変換中の Esc・押し続け・ダイアログやメニューが受けた Esc では止めない
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
      if (document.querySelector("dialog[open]") !== null) return;
      event.preventDefault();
      escPress();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [escPress]);
  const progress: MessageKey | null = (busy && withdrawing) || (stopping && cancelHanded !== null) ? "local.message.withdrawing" : stopping ? "local.message.stopping" : stopState;
  const sent = messages.filter((input, i): input is LocalInput & { state: keyof typeof STATES } => input.state !== "withdrawn" && !landed.has(input) && !(input.state === "delivered" && i < messages.length - 1));
  const failed = sent.find((input) => input.state === "failed");
  const reasonOf = (input: LocalInput): { part: string; key: MessageKey } | null => {
    if (stopped) return input.state === "pending" && resumable && runningPath === null ? { part: "resume-first", key: "local.message.resumeFirst" } : null;
    return isDelayed(input, now) ? { part: "delay", key: delayReason } : null;
  };
  const actionsOf = (input: LocalInput): ReactNode => {
    if (input.state === "failed") {
      return (
        <div className="nd-sent-actions">
          {/* 停止中は、戻す欄が無い。別のセッションから届いた文は、人の文として送り直させない */}
          {stopped || isFromSession(input) ? null : (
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
  };
  const imagesNote = (input: LocalInput): ReactNode => (input.images === undefined ? null : <span className="nd-note">{t("local.message.image.count", { count: input.images.length })}</span>);
  // 1 行には 1 つの文の状態だけを出し、開くと、どの文も全文と理由を添えて並べる
  const sentLine = (input: (typeof sent)[number]) => {
    const reason = reasonOf(input);
    return (
      <DockLine
        part="sent"
        actions={actionsOf(input)}
        more={
          <div className="nd-sent-messages">
            {sent.map((each) => {
              const why = reasonOf(each);
              return (
                <div key={each.input_id} data-message={each.state}>
                  <p className="nd-plain">{each.answers.join("\n")}</p>
                  {imagesNote(each)}
                  <p>
                    <StatusBadge {...stateOf(each)} />
                  </p>
                  {why === null ? null : <p className="nd-note" data-part={why.part}>{t(why.key)}</p>}
                  {actionsOf(each)}
                </div>
              );
            })}
          </div>
        }
      >
        <StatusBadge {...(reason === null ? shortStateOf(input) : { tone: STATES[input.state].tone, labelKey: reason.key })} /> {input.answers.join(" ")} {imagesNote(input)}
      </DockLine>
    );
  };
  // 書いている間だけ出す知らせ
  const typing = (): ReactNode => {
    if (text.trim() === "") return null;
    if (approvalPath !== null) {
      return (
        <p className="nd-dock-text" role="status" data-part="not-approval">
          {t("local.message.notApproval")} <Link to={approvalPath}>{t("local.message.answer")}</Link>
        </p>
      );
    }
    // 端末で打つときの ! と違うので知らせる。送ることは止めない
    return text.startsWith("!") || menu.unknown ? <DockLine part="not-command" role="status">{t("local.message.notCommand")}</DockLine> : null;
  };
  // 欄の上に出すのは、当たるもののうち先に並ぶ 1 つだけ。送れなかったこととエラーを先にする
  const own = (): ReactNode => {
    if (!stopped && voice.failure !== null) return voice.failure;
    if (!stopped && error !== null) {
      return (
        <p key={error} className="nd-dock-text nd-error" id={`${id}-error`} role="alert">
          {t(error)}
        </p>
      );
    }
    // 録音は人が今している操作なので、送れなかった文より先にする
    if (!stopped && voice.line !== null) return voice.line;
    if (failed !== undefined) return sentLine(failed);
    if (stopped) return null;
    return typing() ?? (progress === null ? null : <DockLine part="stop" role="status">{t(progress)}</DockLine>);
  };
  // 停止中は、待っている文の取り下げと再開の案内をここに出す。動いている間の文は、会話の末尾の行で分かる
  const last = stopped ? sent.at(-1) : undefined;
  const line = alert ?? own() ?? (last === undefined ? activity : sentLine(last));
  const escHint = takesEsc && !touch;
  // 空の案内は role="alert" だけで伝える。欄の説明にもすると、2 回読まれる
  const described = [...(error !== null && error !== "local.message.required" ? [`${id}-error`] : []), ...(approvalPath === null ? [] : [`${id}-note`])];
  return (
    <form className="nd-composer" onSubmit={submit} onMouseDown={keepFocus} onDragOver={stopped ? undefined : onDragOver} onDrop={stopped ? undefined : onDrop} noValidate>
      {line}
      {halt === null ? null : (
        <div className="nd-halt">
          {escHint ? (
            <span className="nd-note" id={`${id}-esc`}>
              {t("local.message.escHint")}
            </span>
          ) : null}
          {/* 取り消しと停止で key を分け、押している間に替わったら、離しても次の操作を押したことにしない */}
          <Button
            key={halt.key}
            needsConnection={!online}
            disabled={halt.disabled}
            aria-describedby={escHint ? `${id}-esc` : undefined}
            onClick={(event) => {
              halt.press();
              // キーボードで押したときは、押せなくなるボタンから欄へフォーカスを移す
              if (event.detail === 0) box.current?.focus({ preventScroll: true });
            }}
          >
            <Icon>
              <rect x="7" y="7" width="10" height="10" rx="1" fill="currentColor" />
            </Icon>
            {t(halt.labelKey)}
          </Button>
        </div>
      )}
      {stopped ? (
        <>
          {movedAway ? null : runningPath === null ? (
            <div className="nd-composer-resume" data-part="composer-resume">
              <p className="nd-note">{t("local.message.stopped")}</p>
              {resume}
            </div>
          ) : (
            <p className="nd-note">
              {t("local.message.movedOn")} <Link to={runningPath}>{t("local.message.openRunning")}</Link>
            </p>
          )}
          {statusLine}
        </>
      ) : (
        <>
          <AttachedImages attachments={attachments} />
          <AttachedElements
            elements={elements}
            remove={(index) => {
              attached.put((last) => last.filter((_, i) => i !== index));
              // 押したボタンが消えるので、フォーカスを欄へ移す
              box.current?.focus({ preventScroll: true });
            }}
          />
          <div className="nd-composer-box">
            {menu.list}
            {takesImages ? (
              <>
                <input
                  ref={picker}
                  type="file"
                  multiple
                  hidden
                  accept={INPUT_IMAGE_TYPES.join(",")}
                  onChange={(event) => {
                    attachments.add([...(event.target.files ?? [])]);
                    // 外した画像をもう一度選んでも届くようにする
                    event.target.value = "";
                  }}
                />
                <Button title={t("local.message.image.attach")} onClick={() => picker.current?.click()}>
                  <Icon>
                    <path d="M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 8.5h.01" />
                  </Icon>
                  <span className="nd-visually-hidden">{t("local.message.image.attach")}</span>
                </Button>
              </>
            ) : null}
            <label className="nd-visually-hidden" htmlFor={id}>
              {t("local.message.label")}
            </label>
            <textarea
              ref={box}
              id={id}
              rows={2}
              value={text}
              placeholder={
                tab?.name != null
                  ? t(working ? "local.message.placeholderToQueued" : "local.message.placeholderTo", { name: tab.name })
                  : t(working ? (narrow ? "local.message.placeholderQueuedShort" : "local.message.placeholderQueued") : "local.message.placeholder")
              }
              onChange={(event) => setText(event.target.value)}
              onFocus={voice.touch}
              readOnly={voice.recording}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              enterKeyHint={touch ? "enter" : "send"}
              aria-invalid={error !== null}
              aria-describedby={described.length === 0 ? undefined : described.join(" ")}
              {...(commands === null ? {} : menu.fieldProps)}
            />
            {voice.mic}
            {voice.done ?? (
              <Button type="submit" variant="primary" needsConnection={!online} disabled={busy || attachments.checking || empty} title={t(touch ? "local.message.send" : "local.message.keys")}>
                <Icon>
                  <path d="M12 19V5M6 11l6-6 6 6" />
                </Icon>
                <span className="nd-visually-hidden">{t("local.message.send")}</span>
              </Button>
            )}
            {voice.said}
          </div>
          {approvalPath === null ? null : (
            <p className="nd-visually-hidden" id={`${id}-note`}>
              {t("local.message.note")}
            </p>
          )}
          {statusLine}
        </>
      )}
    </form>
  );
}
