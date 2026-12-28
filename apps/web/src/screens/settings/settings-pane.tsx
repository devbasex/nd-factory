import { type MouseEvent, type ReactNode, useEffect, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { PANEL_BODY } from "../../ui/panel-body.ts";

// 設定の項目の中身を入れ替えて開く欄の決まり（web-settings.md の「設定」）。入力して最後に確定する欄は、確定のボタンと並べた
// 「キャンセル」と Esc で戻る。その場で保存する欄は取り消すものが無いので、見出しの「‹ 一覧の名前」から戻る

/** 一覧から欄を開くリンクに付ける state。戻るときに、開いた分の履歴を 1 つ戻せるかを見分ける */
export const FROM_LIST = { fromList: true };

/** この欄を一覧から開いたか */
export function useFromList(): boolean {
  return (useLocation().state as { fromList?: unknown } | null)?.fromList === true;
}

/**
 * 欄を閉じて一覧（to）へ戻る。URL から直に開いた欄には戻る先の履歴が無いので、一覧に置き換える。
 * 一覧と欄が別のルートなら、開いていたものの名前（data-opens の値）を opened に渡し、置き換えた一覧がその行へフォーカスを移せるようにする
 */
export function useBackToList(to: string, opened?: string): { back: () => void } {
  const { key } = useLocation();
  const fromList = useFromList();
  const navigate = useNavigate();
  // 履歴を戻すのは押した後に効く。続けて押しても 2 つ戻さない
  const left = useRef<string | null>(null);
  const back = () => {
    if (left.current === key) return;
    left.current = key;
    if (fromList) void navigate(-1);
    else void navigate(to, { replace: true, ...(opened === undefined ? {} : { state: { opened } }) });
  };
  return { back };
}

/** その場で保存する欄の見出し。「‹ 一覧の名前 / いま開いているもの」の形にする。to は一覧の path、opened は useBackToList に渡す値 */
export function PaneHeading({ to, list, opened, children }: { to: string; list: string; opened?: string; children: ReactNode }) {
  const { back } = useBackToList(to, opened);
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
 * pane は開いている欄の名前で、一覧を出していれば null。返す ref を、一覧と欄を包む要素に付ける。
 * 一覧と欄が別のルートなら、部品を作り直すので、移る前に開いていたもの（一覧なら null）を was に渡す
 */
export function usePaneFocus(pane: string | null, was: string | null = pane) {
  const box = useRef<HTMLDivElement>(null);
  const before = useRef(was);
  useEffect(() => {
    const was = before.current;
    before.current = pane;
    if (was === pane) return;
    if (pane !== null) {
      const title = box.current?.querySelector<HTMLElement>("[data-pane-title]");
      title?.focus();
      // パネルの配置（640 px 以上）では、本文をパネルの中で送り、タブの列の分だけ見える高さが減る。開いた欄の入力が見えるよう、見出しをパネルの上端へ送る
      if (title?.closest(PANEL_BODY) != null) title.scrollIntoView?.({ block: "start" });
      return;
    }
    const openers = [...(box.current?.querySelectorAll<HTMLElement>("[data-opens]") ?? [])];
    // 開いたものが一覧にまだ無ければ（作ったばかりなど）、最後のリンク（作成）へ戻す
    (openers.find((opener) => opener.dataset["opens"] === was) ?? openers.at(-1))?.focus();
  }, [pane]);
  return box;
}

/**
 * 入力して最後に確定する欄の「キャンセル」。書きかけがあっても確かめずに閉じる（fewer-actions.md の確認の一覧の 26）。
 * 書きかけを戻せるようにするのは呼び手で、onCancel の中で入力をページの状態に残し、案内の「入力に戻る」で開き直す。busy の間は効かない。
 * 返す box を欄を包む要素に付けると、欄の中の Esc も同じに扱う
 */
export function useCancel({ busy, onCancel }: { busy: boolean; onCancel: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const request = () => {
    if (!busy) onCancel();
  };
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
  return { box, request };
}
