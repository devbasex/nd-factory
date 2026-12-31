import { INPUT_IMAGE_TYPES } from "@nd-factory/contracts/rows/local";
import { type ClipboardEvent, type KeyboardEvent, type ReactNode, useContext, useRef } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { NARROW_MEDIA, useMedia } from "../documents/media.ts";
import { SessionTabContext } from "../frame/session-tab.ts";
import { AttachedElements } from "./attached-elements-view.tsx";
import type { ComposerDraft } from "./composer-draft.ts";
import type { Writing } from "./composer-writing.ts";
import { AttachedImages, type Attachments } from "./image-attachments.tsx";

// 会話の入力欄（message-composer.tsx）の、文を書く欄と、その中のボタンと、添えたものの一覧

/** 上下のキーで履歴をたどる。修飾のキーと一緒のときは、欄の今の動きに任せる */
function recallOnArrow(event: KeyboardEvent<HTMLTextAreaElement>, recallBy: ComposerDraft["recallBy"]): void {
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
  if (recallBy(event.currentTarget, event.key === "ArrowUp" ? -1 : 1)) event.preventDefault();
}

/** Enter で送り、Shift+Enter と Alt+Enter は改行にする。タッチの端末では Enter を改行のまま通す。変換を確定する Enter では送らない（Safari は確定の後に届くので、keyCode の 229 でも見分ける） */
function onComposerKey(event: KeyboardEvent<HTMLTextAreaElement>, { voice, menu, draft }: Writing, touch: boolean): void {
  if (event.nativeEvent.isComposing || event.keyCode === 229 || voice.recording) return;
  // 命令の候補が開いている間は、一覧が先に受ける
  if (menu.onKeyDown(event)) return;
  if (event.key === "ArrowUp" || event.key === "ArrowDown") return recallOnArrow(event, draft.recallBy);
  if (event.key !== "Enter" || touch || (event.shiftKey && !event.altKey)) return;
  event.preventDefault();
  // Alt+Enter で改行を入れないブラウザーがある。値を書き換えると元に戻す操作が効かなくなるので、打ったのと同じ形で入れる
  if (event.altKey) document.execCommand("insertText", false, "\n");
  else if (!event.repeat) event.currentTarget.form?.requestSubmit();
}

function AttachButton({ add }: { add: Attachments["add"] }) {
  const { t } = useI18n();
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        accept={INPUT_IMAGE_TYPES.join(",")}
        onChange={(event) => {
          add([...(event.target.files ?? [])]);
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
  );
}

/** 空の欄に出す案内文。working は会話が処理の途中か */
function usePlaceholder(working: boolean): string {
  const { t } = useI18n();
  // スマートフォンの幅では、案内文を短くし、欄のボタンの下に潜らせない
  const narrow = useMedia(NARROW_MEDIA);
  // パネルの配置のチャットのタブ。並べた会話へ取り違えて送らないよう、空の欄にセッションの名前を出す（docs/nd-factory/panel-layout.md の「セッションのタブ」）
  const name = useContext(SessionTabContext)?.name ?? null;
  if (name !== null) return t(working ? "local.message.placeholderToQueued" : "local.message.placeholderTo", { name });
  if (!working) return t("local.message.placeholder");
  return t(narrow ? "local.message.placeholderQueuedShort" : "local.message.placeholderQueued");
}

type FieldProps = {
  id: string;
  writing: Writing;
  /** 許可か承認を待っている間か。ここに書いても承認にならないことを、読み上げでも伝える */
  awaitsApproval: boolean;
  working: boolean;
  online: boolean;
  touch: boolean;
  takesImages: boolean;
  machineId: string | undefined;
  /** 欄のすぐ下に出す、セッションの状態の 1 行 */
  statusLine: ReactNode;
};

/** 欄の枠。添えるボタン・文の欄・マイク・送るボタンを並べる */
function FieldBox({ id, writing, awaitsApproval, working, online, touch }: Omit<FieldProps, "statusLine" | "takesImages" | "machineId">) {
  const { t } = useI18n();
  const { box, draft, attachments, voice, menu, hasCommands, error, sendable } = writing;
  const placeholder = usePlaceholder(working);
  // 空の案内は role="alert" だけで伝える。欄の説明にもすると、2 回読まれる
  const described = [...(error !== null && error !== "local.message.required" ? [`${id}-error`] : []), ...(awaitsApproval ? [`${id}-note`] : [])];
  // 文も一緒に写したとき（表計算のセルなど）は、文の貼り付けとして扱う
  const onPaste = (event: ClipboardEvent) => {
    if (event.clipboardData.files.length === 0 || event.clipboardData.getData("text/plain") !== "") return;
    event.preventDefault();
    attachments.add([...event.clipboardData.files]);
  };
  return (
    <div className="nd-composer-box">
      {menu.list}
      <AttachButton add={attachments.add} />
      <label className="nd-visually-hidden" htmlFor={id}>
        {t("local.message.label")}
      </label>
      <textarea
        ref={box}
        id={id}
        rows={2}
        value={draft.text}
        placeholder={placeholder}
        onChange={(event) => draft.setText(event.target.value)}
        onFocus={voice.touch}
        readOnly={voice.recording}
        onKeyDown={(event) => onComposerKey(event, writing, touch)}
        onPaste={onPaste}
        enterKeyHint={touch ? "enter" : "send"}
        aria-invalid={error !== null}
        aria-describedby={described.length === 0 ? undefined : described.join(" ")}
        {...(hasCommands ? menu.fieldProps : {})}
      />
      {voice.mic}
      {voice.done ?? (
        <Button type="submit" variant="primary" needsConnection={!online} disabled={!sendable} title={t(touch ? "local.message.send" : "local.message.keys")}>
          <Icon>
            <path d="M12 19V5M6 11l6-6 6 6" />
          </Icon>
          <span className="nd-visually-hidden">{t("local.message.send")}</span>
        </Button>
      )}
      {voice.said}
    </div>
  );
}

/** 送れる会話の欄と、その上に並べる添えた画像と要素 */
export function ComposerField({ statusLine, takesImages, machineId, ...props }: FieldProps) {
  const { t } = useI18n();
  const { id, writing, awaitsApproval } = props;
  const { attachments, attached, focusField } = writing;
  return (
    <>
      <AttachedImages attachments={attachments} takesImages={takesImages} machineId={machineId} />
      <AttachedElements
        elements={attached.elements}
        remove={(index) => {
          attached.put((last) => last.filter((_, i) => i !== index));
          // 押したボタンが消えるので、フォーカスを欄へ移す
          focusField();
        }}
      />
      <FieldBox {...props} />
      {awaitsApproval ? (
        <p className="nd-visually-hidden" id={`${id}-note`}>
          {t("local.message.note")}
        </p>
      ) : null}
      {statusLine}
    </>
  );
}
