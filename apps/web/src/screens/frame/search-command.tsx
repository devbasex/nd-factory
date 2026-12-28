import { type KeyboardEvent as ReactKeyboardEvent, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { ComboboxOption } from "../../ui/combobox-option.tsx";
import { useUnsaved } from "../../ui/draft.ts";
import { openModal } from "../../ui/open-modal.ts";
import type { SessionFeed } from "../local/session-feed.ts";
import { NewSessionDialog } from "../local/new-session-dialog.tsx";
import { withoutPanel } from "../local/side-panel.tsx";
import type { SideKindId } from "../../ui/panels.ts";
import { OpenTerminalContext } from "./open-terminal.ts";
import { useOpenMessages } from "./open-messages.ts";
import { FileSearchContext } from "./file-search.ts";
import { PanelDockContext, showSideKind } from "./panel-dock.ts";
import { type Candidate, candidatesOf, findCandidates, MAX_PER_KIND } from "./search-candidates.ts";
import { useShortcut } from "./shortcut.ts";
import type { SidePane } from "./side-pane.ts";
import { DocumentListContext } from "../documents/document-url.ts";

// ヘッダーの検索・コマンド（docs/nd-factory/detail/web-ui.md の「検索・コマンド」）。
// ボタンか Ctrl K（macOS は ⌘K）で開き、1 つの入力で探して移る

export type SearchCommandProps = {
  feed: SessionFeed;
  // 選んでいるチーム。null は「すべてのチーム」
  teamId: string | null;
  // 持ち主のチーム
  owned: readonly { team_id: string; name: string }[];
  // そのチームのセッションの一覧にする
  onTeamList: (teamId: string) => void;
  // サイドバーの開閉と中身。横に並べない幅では null
  side: Pick<SidePane, "open" | "kind" | "toggle" | "show"> | null;
};

export function SearchCommand({ feed, teamId, owned, onTeamList, side }: SearchCommandProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [shown, setShown] = useState<"search" | "newSession" | null>(null);
  // パネルの配置を描いている間だけ「初めの配置に戻す」を出す
  const dock = useContext(PanelDockContext);
  const fileSearch = useContext(FileSearchContext);
  const openList = useContext(DocumentListContext);
  const openMessages = useOpenMessages();
  const openTerminal = useContext(OpenTerminalContext);
  const close = () => setShown(null);

  const shortcut = useShortcut("k", () => setShown("search"));

  // 畳むか中身を替えて、開く前にいた所が見えなくなったら、フォーカスをアクティビティバーのアイコンへ移す
  const keepFocus = (kind: SideKindId) =>
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) document.querySelector<HTMLElement>(`[data-activity-item="${kind}"]`)?.focus();
    });
  const showSide = (kind: SideKindId) => {
    if (side !== null) showSideKind(dock, side, kind);
    keepFocus(kind);
  };

  const pick = ({ go }: Candidate) => {
    if ("to" in go) {
      close();
      // 文書の一覧は、URL を変えずにサイドバーで開く
      if (openList?.(go.to) === true) keepFocus("documents");
      else void navigate(go.to);
    } else if ("toggle" in go) {
      close();
      side?.toggle();
      if (side !== null) keepFocus(side.kind);
    } else if ("side" in go) {
      close();
      showSide(go.side);
    } else if ("layout" in go) {
      close();
      dock?.reset();
    } else if ("open" in go) {
      if (go.open === "newSession") return setShown("newSession");
      close();
      if (go.open === "messages") openMessages?.();
      else if (go.open === "terminal") openTerminal?.();
      else fileSearch?.open();
    }
    else {
      close();
      onTeamList(go.teamList);
      void navigate(routePath("R2"), { state: { showList: true } });
    }
  };

  return (
    <>
      <button
        type="button"
        className="nd-header-item nd-find"
        // 見えている文字をそのまま名前にする（WCAG 2.5.3）
        aria-label={`${t("frame.search.title")} ${shortcut}`}
        aria-haspopup="dialog"
        onClick={() => setShown("search")}
        data-nav="search"
      >
        <Icon>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-4-4" />
        </Icon>
        <span>{t("frame.search.title")}</span> <kbd>{shortcut}</kbd>
      </button>
      {shown === "search" ? <SearchDialog feed={feed} teamId={teamId} owned={owned} sideOpen={side?.open ?? null} layout={dock !== null} terminal={openTerminal !== null} onPick={pick} onClose={close} /> : null}
      <NewSessionDialog open={shown === "newSession"} onClose={close} feed={feed} teamId={teamId} owned={owned} />
    </>
  );
}

type DialogProps = Pick<SearchCommandProps, "feed" | "teamId" | "owned"> & { sideOpen: boolean | null; layout: boolean; terminal: boolean; onPick: (candidate: Candidate) => void; onClose: () => void };

// フォーカスは入力欄に置いたまま、選んでいる行を aria-activedescendant で読み上げに伝える（ARIA の combobox の形）
function SearchDialog({ feed, teamId, owned, sideOpen, layout, terminal, onPick, onClose }: DialogProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const search = withoutPanel(useLocation().search);
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  useUnsaved(true);
  // 終わった会話もここで探せるよう、開いている間は止まった置き場の会話も読む（#1267）
  const { watchPast } = feed;
  useEffect(() => watchPast(), [watchPast]);
  // 選んでいる候補の ID。開いている間に一覧が読み直されても、選んだ行を動かさない
  const [picked, setPicked] = useState<string | null>(null);

  const flags = useContext(FeatureFlagsContext);
  const candidates = useMemo(() => candidatesOf({ feed, teamId, owned, flags, sideOpen, search, layout, terminal }, i18n), [feed, teamId, owned, flags, sideOpen, search, layout, terminal, i18n]);
  const { groups, total, truncated } = useMemo(() => findCandidates(candidates, query), [candidates, query]);
  const items = groups.flatMap((group) => group.items);
  const at = Math.max(0, items.findIndex((item) => item.id === picked));
  const current = items[at];
  const optionId = (candidate: Candidate) => `${id}-${items.indexOf(candidate)}`;

  useEffect(() => {
    const previous = document.activeElement;
    openModal(dialog.current);
    input.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  const onKeyDown = (event: ReactKeyboardEvent) => {
    // 変換中のキーは、変換の候補を選ぶのに使う。確定の Enter でも移らない（Safari は確定の後に届くので、keyCode の 229 でも見分ける）
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setPicked(items.at((at + (event.key === "ArrowDown" ? 1 : -1)) % items.length)?.id ?? null);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (current !== undefined) onPick(current);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="nd-dialog nd-search"
      role="dialog"
      aria-modal="true"
      aria-label={t("frame.search.title")}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="nd-search-top">
        <input
          ref={input}
          type="text"
          role="combobox"
          autoComplete="off"
          aria-label={t("frame.search.label")}
          aria-autocomplete="list"
          aria-expanded={items.length > 0}
          aria-controls={`${id}-list`}
          aria-activedescendant={current === undefined ? undefined : optionId(current)}
          placeholder={t("frame.search.label")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPicked(null);
          }}
          onKeyDown={onKeyDown}
        />
        <Button onClick={onClose}>{t("common.close")}</Button>
      </div>
      <p className="nd-note" role="status">
        {total === 0 ? t("frame.search.none") : t("frame.search.found", { count: total })}
        {truncated ? ` ${t("frame.search.truncated", { count: MAX_PER_KIND })}` : null}
      </p>
      {/* セッションを読めていない間は、候補に無いことを「無い」と取り違えさせない */}
      {feed.kind === "ready" ? null : (
        <p className="nd-note">{t(feed.kind === "loading" ? "common.loading" : feed.kind === "uncached" ? "state.offlineNotCached" : "local.list.failed")}</p>
      )}
      <div id={`${id}-list`} className="nd-search-list" role="listbox" aria-label={t("frame.search.results")}>
        {groups.map(({ kind, items: options }) => (
          <div key={kind} role="group" aria-labelledby={`${id}-${kind}`} data-kind={kind}>
            <p id={`${id}-${kind}`} role="presentation" className="nd-search-group">
              {t(`frame.search.kinds.${kind}`)}
            </p>
            {options.map((option) => (
              <ComboboxOption key={option.id} id={optionId(option)} selected={option === current} onPick={() => onPick(option)} data-candidate={option.id}>
                <span>{option.label}</span>
                {option.detail === "" ? null : <span className="nd-note">{option.detail}</span>}
              </ComboboxOption>
            ))}
          </div>
        ))}
      </div>
    </dialog>
  );
}
