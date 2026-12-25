import { type ReactNode, useEffect, useRef } from "react";

// combobox の一覧の 1 行（ARIA の combobox の形）。フォーカスは入力欄に置いたまま、選んでいる行を aria-activedescendant で読み上げに伝える。
// 検索・コマンド（frame/search-command.tsx）と、会話の入力欄の命令の候補（local/command-menu.tsx）と、プロジェクトへ追加するリポジトリの候補（project-repositories.tsx）が使う

export type ComboboxOptionProps = {
  id: string;
  selected: boolean;
  onPick: () => void;
  /** 選べない行。理由は中身に書く */
  disabled?: boolean;
  /** ポインターを重ねたとき。重ねた行を選ぶ一覧だけが渡す */
  onHover?: () => void;
  children: ReactNode;
} & { readonly [data: `data-${string}`]: string };

export function ComboboxOption({ id, selected, onPick, disabled = false, onHover, children, ...data }: ComboboxOptionProps) {
  const row = useRef<HTMLDivElement>(null);
  // 選んだ行を、一覧の見える所へ送る
  useEffect(() => {
    if (selected) row.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  return (
    <div
      ref={row}
      id={id}
      role="option"
      aria-selected={selected}
      aria-disabled={disabled || undefined}
      className="nd-combo-option"
      // 押しても、フォーカスを入力欄から動かさない
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHover}
      onClick={disabled ? undefined : onPick}
      {...data}
    >
      {children}
    </div>
  );
}
