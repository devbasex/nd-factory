import type { KeyboardEvent } from "react";

type TabListProps<Kind extends string> = {
  // 中身の欄と結ぶ ID の頭。タブは `<id>-tab-<kind>`、中身の欄は `<id>-body` にする
  id: string;
  label: string;
  tabs: readonly { kind: Kind; label: string }[];
  selected: Kind;
  // 選んでいるタブをもう一度押したときは呼ばない
  onSelect: (kind: Kind) => void;
};

/** タブの並び。選んでいるタブだけを Tab キーで選べ、左右の矢印・Home・End で隣と端のタブへ移る（WAI-ARIA の tabs の型） */
export function TabList<Kind extends string>({ id, label, tabs, selected, onSelect }: TabListProps<Kind>) {
  const at = tabs.findIndex(({ kind }) => kind === selected);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = tabs.length - 1;
    const to = { ArrowLeft: at <= 0 ? last : at - 1, ArrowRight: at >= last ? 0 : at + 1, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    if (to !== at) onSelect(tabs[to]!.kind);
  };
  return (
    <div className="nd-panel-tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map(({ kind, label: name }) => (
        <button
          key={kind}
          type="button"
          role="tab"
          id={`${id}-tab-${kind}`}
          aria-selected={kind === selected}
          aria-controls={kind === selected ? `${id}-body` : undefined}
          tabIndex={kind === selected ? 0 : -1}
          onClick={() => {
            if (kind !== selected) onSelect(kind);
          }}
          data-panel-tab={kind}
        >
          {name}
        </button>
      ))}
    </div>
  );
}
