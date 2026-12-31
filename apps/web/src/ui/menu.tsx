import { type ComponentProps, type FocusEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Icon } from "./button.tsx";
import { useCopy } from "./copy-button.tsx";
import { useUnsaved } from "./draft.ts";

export type MenuProps = {
  // ボタンの中身
  label: ReactNode;
  // ボタンの読み上げの名前。見える文字だけで分かるときは渡さない
  name?: string | undefined;
  className?: string;
  // ボタンの説明（件数など、名前を変えずに読み上げるもの）。無ければ出さない
  description?: string | undefined;
  // ボタンの data-nav（ヘッダーの場所の印）
  nav?: string;
  // ボタンに足す属性（ツールチップと、アクティビティバーの中での止まり方）
  button?: Pick<ComponentProps<"button">, "title" | "tabIndex" | "onFocus"> & { "data-activity-item"?: string };
  // 外側を押したら閉じるか。操作できる所を押したときのほかは、ボタンへフォーカスを戻す
  closeOutside?: boolean;
  // 開いて描き始めるか（URL で開くよう指したとき）
  defaultOpen?: boolean;
  // 開いた中身。close は、選んだ後に閉じてボタンへフォーカスを戻す
  children: (close: () => void) => ReactNode;
};

// 矢印キーで移れる項目（MenuItem・MenuCopy・MenuToggle）の印
const ITEM = "[data-menu-item]";

// 押すと自分でフォーカスか操作を受ける所。本文（main の tabindex="-1"）は含めない
const OPERABLE = 'a[href], button, input, select, textarea, label, summary, [contenteditable], [draggable="true"], [tabindex]:not([tabindex="-1"])';

// キーで移る先の項目の番号。at は今の項目で、項目の上になければ -1。移るキーでなければ null
function nextItem(key: string, at: number, count: number): number | null {
  if (key === "ArrowDown") return (at + 1) % count;
  if (key === "ArrowUp") return at <= 0 ? count - 1 : at - 1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

// 押すと開く小さな面。Escape か、フォーカスが外へ出たときに閉じる。中の項目は、矢印キー・Home・End で移れる
export function Menu({ label, name, description, className, nav, button: buttonProps, closeOutside = false, defaultOpen = false, children }: MenuProps) {
  const [open, setOpen] = useState(defaultOpen);
  useUnsaved(open);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useId();
  const described = useId();
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  useEffect(() => {
    if (!open || !closeOutside) return;
    const onPress = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || root.current?.contains(event.target)) return;
      setOpen(false);
      if (event.target.closest(OPERABLE) !== null) return;
      // 押した所の本文へフォーカスが移るのを止めて、ボタンへ戻す
      event.preventDefault();
      button.current?.focus();
    };
    document.addEventListener("mousedown", onPress);
    return () => document.removeEventListener("mousedown", onPress);
  }, [open, closeOutside]);
  const onKeyDown = (event: KeyboardEvent) => {
    // 中のダイアログが受けた Escape では閉じない
    if (!open || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    const { target } = event;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(ITEM)];
    const at = items.findIndex((item) => item === target);
    // 中の入力欄とダイアログで押したキーは、その欄に任せる
    if (items.length === 0 || (at < 0 && target !== button.current)) return;
    if (event.key === "Enter" && target instanceof HTMLInputElement) {
      // チェックボックスは Enter では切り替わらないので、ボタンの項目にそろえる
      event.preventDefault();
      target.click();
      return;
    }
    const next = nextItem(event.key, at, items.length);
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };
  const onBlur = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  };
  return (
    <div ref={root} className={className === undefined ? "nd-menu" : `nd-menu ${className}`} onKeyDown={onKeyDown} onBlur={onBlur}>
      <button
        {...buttonProps}
        ref={button}
        type="button"
        className="nd-menu-button"
        aria-label={name}
        aria-expanded={open} aria-controls={panel}
        aria-describedby={description === undefined ? undefined : described}
        data-nav={nav}
        onClick={() => setOpen(!open)}
      >
        {label}
      </button>
      {description === undefined ? null : (
        <span id={described} hidden>
          {description}
        </span>
      )}
      <div id={panel} className="nd-menu-panel" hidden={!open}>
        {open ? children(close) : null}
      </div>
    </div>
  );
}

// 項目の絵（24 x 24 の線の絵）
const ICONS = {
  copy: "M9 9h11v11H9zM15 9V4H4v11h5",
  detail: "M4 6h16M4 12h10M4 18h13",
  key: "M8 20a4 4 0 1 0 0-8 4 4 0 0 0 0 8M11 13 20 4M16 8l3 3",
  terminal: "M3 5h18v14H3zM7 10l3 2-3 2M12 15h5",
  stop: "M6 6h12v12H6z",
  pause: "M8 5v14M16 5v14",
  resume: "M7 5l12 7-12 7z",
  restart: "M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  edit: "M4 20l1-4L16 5l3 3L8 19z",
  pin: "M9 4h6l-1 6 3 3H7l3-3zM12 13v7",
  hide: "M4 4h16v16H4zM9 4v16M13 9l4 6M17 9l-4 6",
  login: "M10 4h10v16H10M3 12h11M10 8l4 4-4 4",
  use: "M5 13l4 4L19 7",
  unuse: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M6 6l12 12",
  top: "M5 4h14M12 20V8M7 13l5-5 5 5",
  up: "M12 19V5M6 11l6-6 6 6",
  down: "M12 5v14M6 13l6 6 6-6",
  move: "M4 12h14M13 7l5 5-5 5",
  maximize: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  restore: "M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5",
  close: "M6 6l12 12M18 6 6 18",
  save: "M5 4h11l4 4v12H5zM8 4v5h7V4M8 20v-6h8v6",
  undo: "M8 5 4 9l4 4M4 9h10a5 5 0 0 1 0 10H9",
  redo: "M16 5l4 4-4 4M20 9H10a5 5 0 0 0 0 10h5",
  cut: "M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6M8.5 8 20 19M8.5 16 20 5",
  paste: "M8 5H5v16h14V5h-3M9 3h6v4H9z",
  selectAll: "M4 4h16v16H4zM8 9h8M8 12h8M8 15h8",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14M16 16l4 4",
} as const;

export type MenuIcon = keyof typeof ICONS;

function Face({ icon, children }: { icon: MenuIcon; children: ReactNode }) {
  return (
    <>
      <Icon>
        <path d={ICONS[icon]} />
      </Icon>
      <span className="nd-menu-name">{children}</span>
    </>
  );
}

/** 「⋯」の中の、項目のまとまり。まとまりの間は線で区切る。labelKey は見出しで、無ければ出さない */
export function MenuGroup({ labelKey, children }: { labelKey?: MessageKey; children: ReactNode }) {
  const { t } = useI18n();
  const heading = useId();
  return labelKey === undefined ? (
    <div className="nd-menu-group">{children}</div>
  ) : (
    <div className="nd-menu-group" role="group" aria-labelledby={heading}>
      <p className="nd-menu-heading" id={heading}>
        {t(labelKey)}
      </p>
      {children}
    </div>
  );
}

/** 項目と同じ動きをするキー。shown は項目の右端に出す表記、aria は aria-keyshortcuts の値 */
export type MenuKeys = { readonly shown: string; readonly aria: string };

export type MenuItemProps = {
  icon: MenuIcon;
  children: ReactNode;
  onSelect: () => void;
  // 元に戻せない操作だけに使う
  danger?: boolean;
  // 押せない理由。項目のすぐ下に出し、読み上げでも項目に結び付ける。null は押せる
  reason?: string | null;
  // 理由と説明を出す要素の id。同じ理由で押せない後ろの項目が指すときだけ渡す
  noteId?: string;
  // 前の項目が出している、同じ押せない理由の要素の id。文は重ねて出さず、読み上げで結び付けて押せなくする
  sharedReasonId?: string | undefined;
  // 同じ動きをするキー
  keys?: MenuKeys | undefined;
  // 項目に添える説明。押せるかどうかは変えず、押せない理由と同じ所に 1 つ 1 段落で出す
  notes?: readonly string[];
  // 理由を出さずに押せなくする（操作の途中など）
  disabled?: boolean;
} & Pick<ComponentProps<"button">, "aria-label" | "aria-current"> & { "data-control"?: string };

/** 「⋯」の中の、押すと始まる項目。押せない間も矢印キーで来られるようにし、理由を読み上げで聞けるようにする */
export function MenuItem({ icon, children, onSelect, danger = false, reason = null, noteId, sharedReasonId, keys, notes = [], disabled = false, ...rest }: MenuItemProps) {
  const ownId = useId();
  const note = noteId ?? ownId;
  const blocked = disabled || reason !== null || sharedReasonId !== undefined;
  const isNoted = reason !== null || notes.length > 0;
  return (
    <>
      <button
        type="button"
        {...rest}
        className="nd-menu-item"
        data-menu-item
        data-danger={danger}
        aria-disabled={blocked}
        aria-describedby={isNoted ? note : sharedReasonId}
        aria-keyshortcuts={keys?.aria}
        onClick={blocked ? undefined : onSelect}
      >
        <Face icon={icon}>{children}</Face>
        {keys === undefined ? null : (
          <kbd className="nd-menu-keys" aria-hidden="true">
            {keys.shown}
          </kbd>
        )}
      </button>
      {isNoted ? (
        <div id={note}>
          {reason === null ? null : (
            <p className="nd-note nd-menu-reason" data-part="menu-reason">
              {reason}
            </p>
          )}
          {notes.map((text) => (
            <p key={text} className="nd-note nd-menu-reason" data-part="menu-note">
              {text}
            </p>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** 「⋯」の中の、別のページへ移る項目 */
export function MenuLink({ icon, to, onSelect, children }: { icon: MenuIcon; to: string; onSelect: () => void; children: ReactNode }) {
  return (
    <Link className="nd-menu-item" data-menu-item to={to} onClick={onSelect}>
      <Face icon={icon}>{children}</Face>
    </Link>
  );
}

/** 「⋯」の中の、押すと文をコピーする項目。labelKey は読み上げの名前で、shownKey は狭い列でも 1 行に収まる、その一部の文字。結果を項目の文字で見せるので、メニューを閉じない */
export function MenuCopy({ text, labelKey, shownKey, values }: { text: string; labelKey: MessageKey; shownKey: MessageKey; values?: Readonly<Record<string, string>> }) {
  const { t } = useI18n();
  const { result, copy } = useCopy(text);
  return (
    <MenuItem icon="copy" aria-label={result === null ? t(labelKey, values) : undefined} onSelect={copy}>
      {t(result === null ? shownKey : `copy.${result}`, values)}
    </MenuItem>
  );
}

/** 「⋯」の中の、右端で切り替える項目。押してもメニューを閉じない */
export function MenuToggle({ icon, checked, onChange, children }: { icon: MenuIcon; checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <label className="nd-menu-item">
      <Face icon={icon}>{children}</Face>
      <input type="checkbox" role="switch" data-menu-item checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}
