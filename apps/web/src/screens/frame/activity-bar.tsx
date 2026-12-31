import { type ComponentProps, type KeyboardEvent, type ReactNode, useContext, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Icon } from "../../ui/button.tsx";
import { PANEL_KINDS, SIDE_KINDS, type SideKindId } from "../../ui/panels.ts";
import { NewSessionDialog, type NewSessionDialogProps } from "../local/new-session-dialog.tsx";
import { badgeCount, countedItems } from "./bell-items.ts";
import { useEntryOpen, useOpenEntry } from "./open-entry.ts";
import { PanelDockContext } from "./panel-dock.ts";
import { useShortcut } from "./shortcut.ts";
import type { SidePane } from "./side-pane.ts";

export type ActivityBarProps = Pick<NewSessionDialogProps, "feed" | "teamId" | "owned"> & {
  side: Pick<SidePane, "open" | "kind" | "toggle" | "show">;
  // 下端に置く人のマーク（アカウントのメニュー）。渡した属性をボタンに付ける
  account: (stop: BarStop) => ReactNode;
};

type Item = SideKindId | "new" | "status" | "account";

/** 列の中のボタンに付ける属性。タブキーで止まるのを 1 つだけにする */
export type BarStop = Pick<ComponentProps<"button">, "tabIndex" | "onFocus"> & { "data-activity-item": Item };

// 上下の矢印・Home・End で移る先の番号。ほかのキーなら undefined
const nextIndex = (key: string, now: number, count: number): number | undefined => ({ ArrowUp: (now + count - 1) % count, ArrowDown: (now + 1) % count, Home: 0, End: count - 1 })[key];

/**
 * アクティビティバー（docs/nd-factory/panel-layout.md の「アクティビティバー」）。サイドバーを横に並べる幅だけで、左端に固定して出す。
 * サイドバーの中身を選び、今の中身をもう一度押すか Ctrl B で畳む。タブキーで止まるのは 1 つだけで、列の中は矢印で移る
 */
export function ActivityBar({ side, account, ...newSession }: ActivityBarProps) {
  const { t } = useI18n();
  const dock = useContext(PanelDockContext);
  const bar = useRef<HTMLDivElement>(null);
  const noteId = useId();
  // 一覧と同じく、選んでいないチームのセッションも知らせる
  const attention = newSession.feed.rows.some((row) => row.state === "attention");
  // 待つ件数。ヘッダーのベルと同じ値
  const bell = countedItems(newSession.feed.bell);
  const count = badgeCount(bell);
  // アイコンに重ねる印の、読み上げの説明。印を出さなければ null
  const noteOf = (kind: SideKindId): string | null => {
    if (kind === "session" && attention) return t("frame.activity.attention");
    return kind === "approvals" && bell !== null && count !== null ? t("frame.bell.waiting", { count: bell.length }) : null;
  };
  const [creating, setCreating] = useState(false);
  const openStatus = useOpenEntry("status");
  const isStatusOpen = useEntryOpen("status");
  const [focused, setStop] = useState<Item>(side.kind);
  // トグルが Off になって消えたアイコンには止まれないので、今の中身のアイコンへ戻す
  const stop = focused === "status" && openStatus === null ? side.kind : focused;
  const shortcut = useShortcut("b", () => {
    // 畳むと消える中身にフォーカスを残さない
    if (document.activeElement?.closest("#side") != null) bar.current?.querySelector<HTMLElement>(`[data-activity-item="${side.kind}"]`)?.focus();
    side.toggle();
  });
  const pick = (kind: SideKindId) => {
    // 最大化した組の後ろに隠れていれば、畳まずに見せる
    const revealed = dock?.revealSide() ?? false;
    if (kind !== side.kind) side.show(kind);
    else if (!revealed) side.toggle();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-activity-item]")];
    const now = items.indexOf(event.target as HTMLElement);
    // 開いたメニューの中で押したキーは、その中に任せる
    if (now < 0) return;
    const next = nextIndex(event.key, now, items.length);
    if (next === undefined) return;
    event.preventDefault();
    items[next]!.focus();
  };
  const stopProps = (id: Item): BarStop => ({ tabIndex: stop === id ? 0 : -1, onFocus: () => setStop(id), "data-activity-item": id });
  const itemProps = (id: Item, name: string) => ({ ...stopProps(id), type: "button", "aria-label": name, title: name }) as const;
  return (
    <div className="nd-activity-bar">
      <div ref={bar} role="toolbar" aria-orientation="vertical" aria-label={t("frame.activity.label")} onKeyDown={onKeyDown}>
        {SIDE_KINDS.map((kind) => {
          const name = t(PANEL_KINDS[kind].title);
          const current = kind === side.kind;
          const title = current ? t("frame.activity.toggle", { name, key: shortcut }) : name;
          const note = noteOf(kind);
          const counted = kind === "approvals" && note !== null;
          const describedBy = `${noteId}-${kind}`;
          return (
            <button key={kind} {...itemProps(kind, name)} aria-label={counted ? undefined : name} title={title} aria-describedby={note === null ? undefined : describedBy} aria-pressed={current && side.open} onClick={() => pick(kind)}>
              <Icon>
                <path d={PANEL_KINDS[kind].sidebar.icon} />
              </Icon>
              {note === null ? null : (
                <>
                  {counted ? (
                    <>
                      {/* 見えている件数は名前に含めず説明で読み上げるので、名前は aria-label でなく、見えない文字で付ける（ベルと同じ。WCAG 2.5.3） */}
                      <span className="nd-waiting-name">{name}</span>
                      <span data-count aria-hidden="true" className="nd-count">
                        {count}
                      </span>
                    </>
                  ) : (
                    <span className="nd-activity-dot" aria-hidden="true" />
                  )}
                  {/* 説明を付けるとツールチップが読まれなくなるので、その文も入れる */}
                  <span id={describedBy} hidden>{`${title} ${note}`}</span>
                </>
              )}
            </button>
          );
        })}
        <button {...itemProps("new", t("local.list.new.action"))} aria-haspopup="dialog" onClick={() => setCreating(true)}>
          <Icon>
            <path d="M12 5v14M5 12h14" />
          </Icon>
        </button>
        {openStatus === null ? null : (
          <button {...itemProps("status", t(PANEL_KINDS.status.title))} aria-pressed={isStatusOpen} onClick={openStatus}>
            <Icon>
              <path d="M4 20h16M7 16v-5M12 16V5M17 16V9" />
            </Icon>
          </button>
        )}
        {account(stopProps("account"))}
      </div>
      <NewSessionDialog open={creating} onClose={() => setCreating(false)} {...newSession} />
    </div>
  );
}
