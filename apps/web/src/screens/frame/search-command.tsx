import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import type { SessionFeed } from "../local/session-feed.ts";
import { NewSessionDialog } from "../local/new-session-dialog.tsx";
import { withoutPanel } from "../local/side-panel.tsx";
import { type Candidate, candidatesOf, findCandidates, MAX_PER_KIND } from "./search-candidates.ts";

// ヘッダーの検索・コマンド（docs/nd-factory/detail/web-foundation.md の「検索・コマンド」）。
// ボタンか Ctrl K（macOS は ⌘K）で開き、1 つの入力で探して移る

export type SearchCommandProps = {
  feed: SessionFeed;
  // 選んでいるチーム。null は「すべてのチーム」
  teamId: string | null;
  // 持ち主のチーム
  owned: readonly { team_id: string; name: string }[];
  // すべてのチームの、マシン別の一覧にする
  onMachineList: () => void;
  // そのチームのセッションの一覧にする
  onTeamList: (teamId: string) => void;
};

const isMac = (): boolean => /Mac|iPhone|iPad/.test(navigator.platform);

// macOS の Ctrl K は、入力欄の行の終わりまでを消すキーなので、取らない
const isShortcut = (event: KeyboardEvent, mac: boolean): boolean =>
  event.key.toLowerCase() === "k" && !event.altKey && !event.shiftKey && !event.isComposing && event.metaKey === mac && event.ctrlKey === !mac;

export function SearchCommand({ feed, teamId, owned, onMachineList, onTeamList }: SearchCommandProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [shown, setShown] = useState<"search" | "newSession" | null>(null);
  const [mac] = useState(isMac);
  const shortcut = mac ? "⌘K" : "Ctrl K";
  const close = () => setShown(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isShortcut(event, mac)) return;
      event.preventDefault();
      // 確認などのダイアログに答えている途中では、上に重ねて開かない
      if (document.querySelector("dialog[open]") === null) setShown("search");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mac]);

  const pick = ({ go }: Candidate) => {
    if ("to" in go) {
      close();
      void navigate(go.to);
    } else if ("open" in go && go.open === "newSession") setShown("newSession");
    else {
      close();
      if ("teamList" in go) onTeamList(go.teamList);
      else onMachineList();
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
        <svg className="nd-icon" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-4-4" />
        </svg>
        <span>{t("frame.search.title")}</span> <kbd>{shortcut}</kbd>
      </button>
      {shown === "search" ? <SearchDialog feed={feed} teamId={teamId} owned={owned} onPick={pick} onClose={close} /> : null}
      <NewSessionDialog open={shown === "newSession"} onClose={close} feed={feed} teamId={teamId} owned={owned} />
    </>
  );
}

type DialogProps = Pick<SearchCommandProps, "feed" | "teamId" | "owned"> & { onPick: (candidate: Candidate) => void; onClose: () => void };

// フォーカスは入力欄に置いたまま、選んでいる行を aria-activedescendant で読み上げに伝える（ARIA の combobox の形）
function SearchDialog({ feed, teamId, owned, onPick, onClose }: DialogProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const search = withoutPanel(useLocation().search);
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  // 選んでいる候補の ID。開いている間に一覧が読み直されても、選んだ行を動かさない
  const [picked, setPicked] = useState<string | null>(null);

  const candidates = useMemo(() => candidatesOf({ feed, teamId, owned, search }, i18n), [feed, teamId, owned, search, i18n]);
  const { groups, total, truncated } = useMemo(() => findCandidates(candidates, query), [candidates, query]);
  const items = groups.flatMap((group) => group.items);
  const at = Math.max(0, items.findIndex((item) => item.id === picked));
  const current = items[at];
  const optionId = (candidate: Candidate) => `${id}-${items.indexOf(candidate)}`;

  useEffect(() => {
    const previous = document.activeElement;
    // showModal の無い環境では open の属性で出す
    if (typeof dialog.current?.showModal === "function") dialog.current.showModal();
    else dialog.current?.setAttribute("open", "");
    input.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  useEffect(() => {
    active.current?.scrollIntoView?.({ block: "nearest" });
  }, [current?.id]);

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
              <div
                key={option.id}
                ref={option === current ? active : undefined}
                id={optionId(option)}
                role="option"
                aria-selected={option === current}
                className="nd-search-option"
                data-candidate={option.id}
                // 押しても、フォーカスを入力欄から動かさない
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onPick(option)}
              >
                <span>{option.label}</span>
                {option.detail === "" ? null : <span className="nd-note">{option.detail}</span>}
              </div>
            ))}
          </div>
        ))}
      </div>
    </dialog>
  );
}
