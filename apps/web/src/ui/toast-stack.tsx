import { type CSSProperties, type RefObject, useContext, useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import { NARROW_MEDIA, useMedia } from "../screens/documents/media.ts";
import { useOpenMessages } from "../screens/frame/open-messages.ts";
import { Button, Icon } from "./button.tsx";
import { messageId, type MessageStyle, type SystemMessage, SystemMessagesContext, useSystemMessages } from "./system-messages.ts";
import { useFocusKept, useToastShift, useToastsSpace } from "./toast-place.ts";

// システムメッセージをトーストで出す（docs/nd-factory/detail/system-messages.md の「システムメッセージとトースト」）。どのページでも同じ場所に置き、本文を動かさない

/** 対処が要らないものを出しておく長さ @internal */
export const NOTICE_MS = 8_000;
const LIMIT = { wide: 3, narrow: 1 };
// 出し方ごとの、先に出す順と読み上げの役割
const STYLES: Readonly<Record<MessageStyle, { rank: number; role: "alert" | "status" }>> = {
  action: { rank: 0, role: "alert" },
  progress: { rank: 1, role: "status" },
  notice: { rank: 2, role: "status" },
};

const rankOf = ({ first, style }: SystemMessage): number => (first === true ? -1 : STYLES[style].rank);

const occurrenceOf = (message: SystemMessage): string => `${messageId(message)}:${message.mark}`;

/** 出しているシステムメッセージの置き場。無ければ何も描かない */
export function ToastStack() {
  const messages = useSystemMessages(useContext(SystemMessagesContext));
  const narrow = useMedia(NARROW_MEDIA);
  const [open, setOpen] = useState(false);
  // 読み上げた出来事。まとめて開き直しても、同じものを 2 度伝えない
  const said = useRef(new Set<string>());
  const stack = useRef<HTMLElement>(null);
  const limit = narrow ? LIMIT.narrow : LIMIT.wide;
  // まとめるほど無くなったら、次に増えたときはまとめて出す
  if (open && messages.length <= limit) setOpen(false);
  const ordered = messages.toSorted((a, b) => rankOf(a) - rankOf(b));
  const rows = open ? ordered : ordered.slice(0, limit);
  useFocusKept(stack, rows.map(occurrenceOf).join(" "));
  return rows.length === 0 ? null : (
    <Toasts stack={stack} edge={narrow ? "top" : "bottom"} rows={rows} more={ordered.length - limit} open={open} onOpen={setOpen} said={said.current} />
  );
}

type ToastsProps = { stack: RefObject<HTMLElement | null>; edge: "top" | "bottom"; rows: readonly SystemMessage[]; more: number; open: boolean; onOpen: (open: boolean) => void; said: Set<string> };

function Toasts({ stack, edge, rows, more, open, onOpen, said }: ToastsProps) {
  const { t } = useI18n();
  const shift = useToastShift(stack, edge);
  useToastsSpace(stack, shift);
  const store = useContext(SystemMessagesContext);
  const openMessages = useOpenMessages();
  // 残りは履歴で読む。出しているものも閉じて一覧を隠さない。期限のある問いだけは、答えられるよう残す
  const toHistory = () => {
    for (const message of store.snapshot()) if (message.first !== true) store.close(messageId(message));
    openMessages?.();
  };
  return (
    <section ref={stack} className="nd-toasts" aria-label={t("systemMessages.label")} data-part="toasts" style={{ "--nd-toast-shift": `${shift}px` } as CSSProperties}>
      <ul>
        {rows.map((message) => (
          <Toast key={occurrenceOf(message)} message={message} said={said} />
        ))}
      </ul>
      {more <= 0 ? null : (
        <Button aria-expanded={openMessages === null ? open : undefined} data-part="toast-more" onClick={openMessages === null ? () => onOpen(!open) : toHistory}>
          {open && openMessages === null ? t("systemMessages.fold") : t("systemMessages.more", { count: more })}
        </Button>
      )}
    </section>
  );
}

function Toast({ message, said }: { message: SystemMessage; said: Set<string> }) {
  const { t } = useI18n();
  const store = useContext(SystemMessagesContext);
  const { style, title, text, detail } = message;
  const id = messageId(message);
  const occurrence = occurrenceOf(message);
  const textId = useId();
  const [role] = useState(() => (said.has(occurrence) ? undefined : STYLES[style].role));
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    said.add(occurrence);
  }, [said, occurrence]);
  // 数えるのは見えている間だけ。まとめて隠れている間と、触れている間は消さない
  const passing = style === "notice";
  useEffect(() => {
    if (passing) store.shown(id);
  }, [passing, store, id]);
  useEffect(() => {
    if (!passing || hovered || focused) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const count = () => {
      clearTimeout(timer);
      if (document.visibilityState !== "hidden") timer = setTimeout(() => store.close(id), NOTICE_MS);
    };
    count();
    document.addEventListener("visibilitychange", count);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", count);
    };
  }, [passing, hovered, focused, store, id]);
  return (
    <li
      className="nd-toast"
      data-style={style}
      data-message={message.kind}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      // マウスか指で押したボタンが消えて移ってきたフォーカスでは、止めない。止めると、離れるまで消えない
      onFocus={(event) => setFocused(event.target.matches(":focus-visible"))}
      onBlur={(event) => setFocused(event.currentTarget.contains(event.relatedTarget))}
      onKeyDown={(event) => {
        // 中で開いた確かめのダイアログの Esc では閉じない
        if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open]") !== null) return;
        event.preventDefault();
        store.close(id);
      }}
    >
      <div className="nd-toast-body">
        <div id={textId} role={role}>
          <strong>{title}</strong>
          {text === undefined ? null : <p>{text}</p>}
        </div>
        {detail}
      </div>
      <Button aria-label={t("common.close")} aria-describedby={textId} data-part="toast-close" onClick={() => store.close(id)}>
        <Icon>
          <path d="M6 6l12 12M18 6L6 18" />
        </Icon>
      </Button>
    </li>
  );
}
