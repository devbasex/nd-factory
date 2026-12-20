import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { RetiringConfirmDialog } from "../../ui/confirm-dialog.tsx";

// 設定の項目の中身を入れ替えて開く欄の決まり（web-screens.md の「設定」）。入力して最後に確定する欄は、確定のボタンと並べた
// 「キャンセル」と Esc で戻る。その場で保存する欄は取り消すものが無いので、見出しの「‹ 一覧の名前」から戻る

/** 一覧から欄を開くリンクに付ける state。戻るときに、開いた分の履歴を 1 つ戻せるかを見分ける */
export const FROM_LIST = { fromList: true };

/** この欄を一覧から開いたか */
export function useFromList(): boolean {
  return (useLocation().state as { fromList?: unknown } | null)?.fromList === true;
}

/** 欄を閉じて項目 item の一覧へ戻る。URL から直に開いた欄には戻る先の履歴が無いので、一覧に置き換える */
export function useBackToList(item: string): { to: string; back: () => void } {
  const { pathname, key } = useLocation();
  const fromList = useFromList();
  const navigate = useNavigate();
  const to = `${pathname}?${new URLSearchParams({ item })}`;
  // 履歴を戻すのは押した後に効く。続けて押しても 2 つ戻さない
  const left = useRef<string | null>(null);
  const back = () => {
    if (left.current === key) return;
    left.current = key;
    if (fromList) void navigate(-1);
    else void navigate(to, { replace: true });
  };
  return { to, back };
}

/** その場で保存する欄の見出し。「‹ 一覧の名前 / いま開いているもの」の形にする */
export function PaneHeading({ item, list, children }: { item: string; list: string; children: ReactNode }) {
  const { to, back } = useBackToList(item);
  const onClick = (event: MouseEvent) => {
    // 新しいタブで開くなどは、ブラウザーに任せる
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    back();
  };
  return (
    <div className="nd-pane-heading">
      <Link to={to} onClick={onClick} data-part="back-to-list">
        <span aria-hidden="true">‹ </span>
        {list}
      </Link>
      <span aria-hidden="true">/</span>
      <h2 tabIndex={-1} data-pane-title="">
        {children}
      </h2>
    </div>
  );
}

/**
 * 欄を開いたら見出しへ、一覧へ戻ったら開く前に押したリンク（data-opens が欄の名前と同じもの）へ、フォーカスを移す。
 * pane は開いている欄の名前で、一覧を出していれば null。返す ref を、一覧と欄を包む要素に付ける
 */
export function usePaneFocus(pane: string | null) {
  const box = useRef<HTMLDivElement>(null);
  const before = useRef(pane);
  useEffect(() => {
    const was = before.current;
    before.current = pane;
    if (was === pane) return;
    if (pane !== null) {
      box.current?.querySelector<HTMLElement>("[data-pane-title]")?.focus();
      return;
    }
    const openers = [...(box.current?.querySelectorAll<HTMLElement>("[data-opens]") ?? [])];
    // 開いたものが一覧にまだ無ければ（作ったばかりなど）、最後のリンク（作成）へ戻す
    (openers.find((opener) => opener.dataset["opens"] === was) ?? openers.at(-1))?.focus();
  }, [pane]);
  return box;
}

/**
 * 入力して最後に確定する欄の「キャンセル」。dirty なら、捨ててよいかを 1 回だけ確かめる。busy の間は効かない。
 * 返す box を欄を包む要素に付けると、欄の中の Esc も同じに扱う。dialog は欄と一緒に描く。
 * leave は、キャンセルのほかに入力を捨てて移る操作（選び直しなど）を、同じ確かめに通す
 */
export function useCancel({ dirty, busy, onCancel }: { dirty: boolean; busy: boolean; onCancel: () => void }) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  // 確かめている操作。確かめていなければ null
  const [asking, setAsking] = useState<{ go: () => void } | null>(null);
  const leave = (go: () => void) => {
    if (busy) return;
    if (dirty) setAsking({ go });
    else go();
  };
  const request = () => leave(onCancel);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // 変換中の Esc と、ダイアログやメニューが受けた Esc では閉じない
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const pane = box.current;
      // 閉じた項目の中身も描いてあるので、見えている欄だけを閉じる
      if (pane === null || pane.closest("[hidden]") !== null || document.querySelector("dialog[open]") !== null) return;
      // 欄の余白を押した後は、フォーカスが body にある
      if (event.target !== document.body && !pane.contains(event.target as Node)) return;
      event.preventDefault();
      request();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });
  const dialog = (
    <RetiringConfirmDialog
      open={asking !== null}
      title={t("settings.cancel.title")}
      body={t("settings.cancel.body")}
      confirmLabel={t("settings.cancel.confirm")}
      closeLabel={t("settings.cancel.keep")}
      onConfirm={() => {
        setAsking(null);
        asking?.go();
      }}
      onClose={() => setAsking(null)}
    />
  );
  return { box, request, leave, dialog };
}
