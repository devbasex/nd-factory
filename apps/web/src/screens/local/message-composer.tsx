import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import type { SessionCommands } from "@nd-factory/contracts/session-commands";
import { type DragEvent, type ReactNode, useContext, useId } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey, Translator } from "../../i18n/translate.ts";
import { useVisibleHeight } from "../../ui/visible-height.ts";
import { useMedia } from "../documents/media.ts";
import { SessionTabContext } from "../frame/session-tab.ts";
import { RemainingNote } from "../shared/truncated-note.tsx";
import type { ElementStore } from "./attached-elements.ts";
import type { ComposerPreset } from "./composer-draft.ts";
import { ComposerField } from "./composer-field.tsx";
import { HaltButton, type Sending, useEscHalt, useHalt } from "./composer-halt.tsx";
import { keepFieldFocus } from "./composer-press.ts";
import { useWriting, type Writing } from "./composer-writing.ts";
import { DockLine } from "./dock-line.tsx";
import type { Attachments } from "./image-attachments.tsx";
import type { KeptDrafts } from "./kept-draft.ts";
import type { WaitFacts } from "./message-delay.ts";
import { isActionable } from "./message-history.ts";
import type { LocalInput } from "./question-answer.tsx";
import { type SentContext, sentLine, unlandedOf } from "./sent-line.tsx";
import type { RecognizerMaker } from "./voice-input.ts";

// 手元の会話へ文を送る欄（#401）と、欄の上の 1 行（#951）、音声入力のボタン（#1605、voice-input-view.tsx）。送った文の行は会話の末尾に出す（sent-rows.ts）。欄の上には、渡せなかった文と、停止中に待っている文だけを、操作を添えて出す。
// 書いている途中のものは composer-writing.ts、その文は composer-draft.ts、欄とその中のボタンは composer-field.tsx、止めるボタンと Esc は composer-halt.tsx、送った文の行は sent-line.tsx が持ち、ここはそれらをつなぎ、欄の上に出す 1 行を選ぶ

export type MessageComposerProps = {
  inputs: readonly LocalInput[];
  /** 渡した文のうち、会話に載ったもの */
  landed: ReadonlySet<LocalInput>;
  /** この会話で人が送った文（古い順）。たどり始めたときに読む */
  history(): readonly string[];
  online: boolean;
  busy: boolean;
  /** この会話の nd ランタイムが画像を受け取れるか。受け取れない間は、添えた画像を残して送らせず、理由と次の一手を出す */
  takesImages: boolean;
  machineId?: string | undefined;
  // 会話が処理の途中。今送った文は、その処理が終わるまで渡らない
  working: boolean;
  // 渡す先が動いていない。送ると再開できる会話（stoppedNote のある会話）でだけ欄を出し、ほかでは送った文の結果だけを並べる
  stopped: boolean;
  /** 停止中に、欄に添える案内。欄から送っても渡らない会話なら null */
  stoppedNote?: MessageKey | null;
  // フロントから再開できるセッションか。止まっている間の文は、再開した後に渡る
  resumable: boolean;
  // 別の PC で再開している途中か、移した後。見出しか欄の上に様子を出しているので、再開の案内を出さない
  movedAway?: boolean;
  // 同じセッションで動いている別の会話のパス。この会話は終わっているので、再開でなくそこへ案内する。無ければ null
  runningPath?: string | null;
  // 今の時刻と、渡っていない文に出す理由
  now: number;
  delayReason: MessageKey;
  /** API が返した待たせている理由（held）と合わせて見るもの */
  wait?: WaitFacts;
  preset?: ComposerPreset | null;
  /** 送る。欄は押した時点で空にするので、確定しなかったら onFailed を呼んで文を戻させる */
  // feature は、この文を送るのに使った機能
  send(text: string, images: readonly File[], onFailed: () => void, feature?: MessageFeature): void;
  /** 送ってから一覧に出るまでの文の取り消し。無ければ null */
  sending?: Sending | null;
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
  /** 命令の候補に入らなかった Skill の残りの数。切っていないか、数が届いていなければ undefined */
  skillsRemaining?: number | undefined;
};

/** タッチの端末（指で触り、ポインターを浮かせられない）。ソフトウェアキーボードには Shift+Enter が無いので、Enter を改行にし、送るのはボタンだけにする（#1164） */
const TOUCH = "(pointer: coarse) and (hover: none)";

/** 画像のドラッグを受ける、フォームの処理 */
const dropHandlers = (add: Attachments["add"]) => ({
  onDragOver: (event: DragEvent) => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  },
  onDrop: (event: DragEvent) => {
    if (event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    add([...event.dataTransfer.files]);
  },
});

type LineSources = {
  id: string;
  t: Translator;
  writing: Writing;
  approvalPath: string | null;
  progress: MessageKey | null;
  activity: ReactNode;
  context: SentContext;
};

/** 書いている間だけ出す知らせ */
function typingLine({ t, writing, approvalPath }: LineSources): ReactNode {
  const { text } = writing.draft;
  if (text.trim() === "") return null;
  if (approvalPath !== null) {
    return (
      <p className="nd-dock-text" role="status" data-part="not-approval">
        {t("local.message.notApproval")} <Link to={approvalPath}>{t("local.message.answer")}</Link>
      </p>
    );
  }
  // 候補を上限で切っていれば、候補に無くても Skill かもしれないので、命令でないとは言い切らない
  if (writing.menu.unknown && writing.skillsRemaining !== undefined) {
    return (
      <DockLine part="unlisted-command" role="status" more={<RemainingNote remaining={writing.skillsRemaining} all={t("local.message.commands.rest")} />}>
        {t("local.message.commands.unlisted")}
      </DockLine>
    );
  }
  // 端末で打つときの ! と違うので知らせる。送ることは止めない
  return text.startsWith("!") || writing.menu.unknown ? <DockLine part="not-command" role="status">{t("local.message.notCommand")}</DockLine> : null;
}

/** 欄の上に出すのは、当たるもののうち先に並ぶ 1 つだけ。送れなかったこととエラーを先にする */
function lineOf(sources: LineSources): ReactNode {
  const { id, t, progress, activity, context } = sources;
  const { error, voice } = sources.writing;
  const { sent, stopped, writable } = context;
  // 人が送った文を、仕組みが送った知らせより先にする。先に失敗した知らせが残っていても、送り直しと取り消しを 1 回で押せる（#3592）
  const failures = sent.filter((input) => input.state === "failed");
  const failed = failures.find((input) => input.origin === undefined) ?? failures[0];
  // 停止中は、待っている文の取り下げと再開の案内もここに出す。動いている間の文は、会話の末尾の行で分かる
  const shown = failed ?? (stopped ? sent.at(-1) : undefined);
  if (!writable) return shown === undefined ? activity : sentLine(shown, context, t);
  if (voice.failure !== null) return voice.failure;
  if (error !== null) {
    return (
      <p key={error} className="nd-dock-text nd-error" id={`${id}-error`} role="alert">
        {t(error)}
      </p>
    );
  }
  // 録音は人が今している操作なので、送れなかった文より先にする
  if (voice.line !== null) return voice.line;
  if (shown !== undefined) return sentLine(shown, context, t);
  return typingLine(sources) ?? (progress === null ? activity : <DockLine part="stop" role="status">{t(progress)}</DockLine>);
}

/** 停止中の案内。再開の案内か、動いている別の会話への案内 */
function StoppedNote({ movedAway, runningPath, stoppedNote, resume }: Pick<MessageComposerProps, "movedAway" | "stoppedNote" | "resume"> & { runningPath: string | null }) {
  const { t } = useI18n();
  if (movedAway) return null;
  return runningPath === null ? (
    <div className="nd-composer-resume" data-part="composer-resume">
      <p className="nd-note">{t(stoppedNote ?? "local.message.stopped")}</p>
      {resume}
    </div>
  ) : (
    <p className="nd-note">
      {t("local.message.movedOn")} <Link to={runningPath}>{t("local.message.openRunning")}</Link>
    </p>
  );
}

const NO_WAIT: WaitFacts = { block: null, refusal: null };

export function MessageComposer(props: MessageComposerProps) {
  const { online, stopped, stoppedNote = null, movedAway = false, runningPath = null, approvalPath, statusLine } = props;
  const writable = !stopped || (stoppedNote !== null && !movedAway && runningPath === null);
  const { t } = useI18n();
  const id = useId();
  useVisibleHeight();
  const writing = useWriting(props);
  const { attachments, voice, focusField } = writing;
  const touch = useMedia(TOUCH);
  const tab = useContext(SessionTabContext);
  const messages = props.inputs.filter(isActionable);
  const waiting = messages.findLast((input) => input.state === "pending");
  const { halt, progress, pullBack } = useHalt({ ...props, waiting, putBack: writing.putBack });
  // チャットのタブを並べているときは、最後にフォーカスのあった会話だけが Esc を受け、設定のパネルにフォーカスがある間は受けない。見えない会話の応答を止めない
  const takesEsc = !voice.recording && (tab?.focused ?? true);
  useEscHalt(halt, online && takesEsc);
  const context: SentContext = { ...props, writable, runningPath, wait: props.wait ?? NO_WAIT, sent: unlandedOf(messages, props.landed), pullBack };
  const line = props.alert ?? lineOf({ id, t, writing, approvalPath, progress, activity: props.activity, context });
  return (
    <form className="nd-composer" onSubmit={writing.submit} onMouseDown={keepFieldFocus} {...(writable ? dropHandlers(attachments.add) : {})} noValidate>
      {line}
      {halt === null ? null : <HaltButton id={id} halt={halt} hint={takesEsc && !touch} online={online} focusField={focusField} />}
      {stopped ? <StoppedNote movedAway={movedAway} runningPath={runningPath} stoppedNote={stoppedNote} resume={props.resume} /> : null}
      {writable ? (
        <ComposerField id={id} writing={writing} awaitsApproval={approvalPath !== null} working={props.working && !stopped} online={online} touch={touch} takesImages={props.takesImages} machineId={props.machineId} statusLine={statusLine} />
      ) : (
        statusLine
      )}
    </form>
  );
}
