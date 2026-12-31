import { asyncDataLoaderFeature, type FeatureImplementation, hotkeysCoreFeature, type ItemInstance } from "@headless-tree/core";
import { useTree } from "@headless-tree/react";
import { EDITOR_FILE_LIMITS, type EditorFileEntry, type EditorFileMatch, editorPathOf, type EditorRepository, splitEditorPath } from "@nd-factory/core/editor-files";
import { Fragment, type KeyboardEvent, type ReactNode, useContext, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { Menu, MenuCopy, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import type { SessionIds } from "../../ui/panels.ts";
import { FileSearchContext } from "../frame/file-search.ts";
import { isRenameKey, RENAME_KEYS } from "../frame/shortcut.ts";
import { EditorBlockNotice } from "./editor-block.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { type SessionFiles, type TreeRow, useSessionFiles } from "./editor-connection.ts";
import { useSessionWorking } from "./editor-files.tsx";
import { openFilesOf } from "./editor-open-files.ts";
import { RenameFileDialog } from "./editor-rename.tsx";
import { editorPathLabel, renameBlockOf, shortRepository, takesRename } from "./editor-state.ts";
import { containerOfRow, SESSION_CONTAINER } from "./session-list.ts";
import { sessionPath } from "./session-nav.tsx";
import { SideResume } from "./side-resume.tsx";

// サイドバーのリポジトリのツリーと検索（docs/nd-factory/panel-layout.md の「リポジトリと検索」）。今見ている会話のセッションに合わせ、
// ファイルを押すと、プレビューのファイルのタブで開く。スマートフォンの幅では、下端の帯から 1 つで開く

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

/** サイドバーに出す中身 */
export type FilesKind = "workspace" | "search";

/** ファイルを開く。line が null なら、開いているファイルの今の行のまま出す。preview は、次に開くファイルと入れ替わるタブで開くか */
type OpenFile = (path: string, line: number | null, preview: boolean) => void;

export type SideFilesProps = {
  client: RouteClient<"R17">;
  io: ScreenIo;
  kind: FilesKind;
  // 今見ている会話。開いていなければ null
  talk: SessionIds | null;
  // 今見ているセッションの名前
  name: string | null;
  // 「セッションを選ぶ」。セッションの一覧を出す
  onChoose: () => void;
  // そのセッションの、最後に開いたファイルのタブを出す
  onOpenEditor: () => void;
};

export function SideFiles({ client, io, kind, talk, name, onChoose, onOpenEditor }: SideFilesProps) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  if (talk === null) {
    return (
      <div className="nd-files-none">
        <p>{t(kind === "search" ? "local.files.noneSearch" : "local.files.none")}</p>
        <Button onClick={onChoose}>{t("local.files.choose")}</Button>
      </div>
    );
  }
  const container = containerOfRow(talk, feed.containers);
  const machine = feed.machines.find((one) => one.machine_id === talk.machine_id) ?? null;
  if (container === null && feed.kind === "loading") return <Loading />;
  if (container === null && feed.kind === "error") return <ErrorNotice code="unavailable" onRetry={feed.reload} />;
  if (container === null && feed.kind === "uncached") return <EmptyState kind="offlineNotCached" nextTo={routePath("R14")} />;
  if (container === null || machine === null) {
    const block = SESSION_CONTAINER.test(talk.container_id) ? "others" : "outside";
    return <EditorBlockNotice block={block} machine={null} projectId={undefined} resume={null} onRetry={() => {}} />;
  }
  return (
    <SessionSideFiles
      // セッションが替わったら、前のセッションのツリーと結果を残さない
      key={`${container.machine_id}/${container.session_id}`}
      client={client}
      kind={kind}
      name={name}
      machine={machine}
      container={container}
      resume={<SideResume client={client} io={io} machine={machine} container={container} talk={talk} />}
      onOpenEditor={onOpenEditor}
      talk={talk}
    />
  );
}

type SessionSideFilesProps = Pick<SideFilesProps, "client" | "kind" | "name" | "onOpenEditor"> & { talk: SessionIds; machine: MachineRow; container: ContainerRow; resume: ReactNode };

function SessionSideFiles({ client, kind, name, talk, machine, container, resume, onOpenEditor }: SessionSideFilesProps) {
  const { files, state, block } = useSessionFiles(client, machine, container);
  const working = useSessionWorking(container);
  // 前に読んだツリーがあれば、つながるのを待たずに出す
  const hasTree = state.linked || files.listings.size > 0;
  const openFile: OpenFile = (path, line, preview) => {
    void openFilesOf(files).open({ target: { path, line, issue: null }, preview, talk: sessionPath(talk) }, { issue: null, candidates: [{ path, place: "main" }] });
    onOpenEditor();
  };
  // リポジトリが 2 つ以上あるときの主リポジトリの名前
  const main = state.others.length === 0 ? null : container.repository;
  const isBlocked = block !== null && block !== "dropped";
  return (
    <>
      {block === null ? null : <EditorBlockNotice block={block} machine={machine} projectId={container.project_id} resume={resume} onRetry={files.retry} />}
      {isBlocked ? null : kind === "search" ? (
        <FileSearch files={files} linked={state.linked} main={main} name={name} onOpen={openFile} />
      ) : hasTree ? (
        <FileTree files={files} main={container.repository} linked={state.linked} changed={state.changed} renameBlock={renameBlockOf({ takes: takesRename(machine), working, linked: state.linked })} onOpen={openFile} />
      ) : (
        <Loading />
      )}
    </>
  );
}

// ツリーの根。リポジトリからの相対の path と重ならない名前にする
const ROOT = "/";
type TreeEntry = TreeRow["data"];
const ROOT_ENTRY: TreeEntry = { name: "", kind: "directory" };

/** フォルダーを先に、名前の順に並べる */
const byKindAndName = (a: EditorFileEntry, b: EditorFileEntry): number => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name);

/** ツリーのキー。行の「⋯」のメニューの中で押したキーでは、ツリーの行を動かさない。部品の設定は、キーごとの一部だけを書き換えられないので、部品が決めたキーに条件を足す */
const rowHotkeysFeature: FeatureImplementation = {
  ...hotkeysCoreFeature,
  onTreeMount(tree, element) {
    for (const hotkey of Object.values(tree.getHotkeyPresets())) hotkey.isEnabled = () => document.activeElement?.closest(".nd-files-menu") == null;
    hotkeysCoreFeature.onTreeMount?.(tree, element);
  },
};

/** リポジトリの行。主リポジトリ（main）を先に並べる */
const repositoryRows = (main: string, others: readonly EditorRepository[]): TreeRow[] =>
  [{ repo: main, cloned: true }, ...others].map(({ repo, cloned }) => ({ id: editorPathOf(repo, ""), data: { name: shortRepository(repo), kind: cloned ? "directory" : "missing" } }));

/** 一覧の部品（headless-tree）に、リポジトリの一覧の読み方とファイルの開き方を渡す。failed は、一覧を読めなかったフォルダー */
function useRepositoryTree({ files, main, onOpen }: { files: SessionFiles; main: string; onOpen: OpenFile }) {
  const [failed, setFailed] = useState<readonly string[]>([]);
  const [expandedItems, setExpanded] = useState<string[]>(files.expanded);
  useEffect(() => {
    files.expanded = expandedItems;
  }, [files, expandedItems]);
  const mainRow = editorPathOf(main, "");
  // 根の一覧の答えに入っている、主リポジトリの一覧。主リポジトリの行の中身に使い、同じ一覧を 2 度読まない
  const mainEntries = useRef<readonly EditorFileEntry[] | null>(null);
  const tree = useTree<TreeEntry>({
    rootItemId: ROOT,
    features: [asyncDataLoaderFeature, rowHotkeysFeature],
    state: { expandedItems },
    setExpandedItems: setExpanded,
    getItemName: (item) => item.getItemData().name,
    isItemFolder: (item) => item.getItemData().kind === "directory",
    createLoadingItemData: () => ({ name: "", kind: "other" }),
    dataLoader: {
      getItem: () => ROOT_ENTRY,
      async getChildrenWithData(parent) {
        // 主リポジトリのファイルは、リポジトリからの相対の path のまま指す
        const isMain = parent === ROOT || parent === mainRow;
        const keep = (rows: TreeRow[]) => {
          files.remember(parent, rows);
          return rows;
        };
        const rowsOf = (entries: readonly EditorFileEntry[]) => keep([...entries].sort(byKindAndName).map((data) => ({ id: isMain ? data.name : `${parent}/${data.name}`, data })));
        const known = mainEntries.current;
        if (parent === mainRow && known !== null) {
          mainEntries.current = null;
          return rowsOf(known);
        }
        const reply = await files.request({ op: "list", path: isMain ? "" : parent });
        const entries = reply.ok && "entries" in reply ? reply.entries : null;
        setFailed((last) => [...last.filter((one) => one !== parent), ...(entries === null ? [parent] : [])]);
        // 読めなければ、前に読んだ中身を残す
        if (entries === null) return [...(files.listings.get(parent) ?? [])];
        const others = reply.ok ? (reply.others ?? []) : [];
        if (parent !== ROOT || others.length === 0) return rowsOf(entries);
        if (!files.hasRepositories) {
          files.hasRepositories = true;
          files.expanded = [...files.expanded, mainRow];
          setExpanded(files.expanded);
        }
        if (files.expanded.includes(mainRow)) mainEntries.current = entries;
        return keep(repositoryRows(main, others));
      },
    },
    onPrimaryAction: (item) => {
      if (item.getItemData().kind === "file") onOpen(item.getId(), null, true);
      // 開くフォルダーは、前に読んだ一覧を出したまま読み直す。初めて開くときは、部品が読む
      else if (item.isFolder() && !item.isExpanded() && item.getChildren().length > 0) void item.invalidateChildrenIds(true);
    },
  });
  return { tree, failed, mainRow };
}

type RepositoryTree = ReturnType<typeof useRepositoryTree>;

/** 前に読んだツリーを初めに出し、つながったら読み直す。返すのは、前に読んだままの一覧と、読めなかった一覧を読み直す関数 */
function useReread({ tree, failed }: RepositoryTree, files: SessionFiles, linked: boolean): () => void {
  // 前に読んだツリーのうち、開いて見えていたフォルダーを初めに出す。返すのは、まだ読み直していないフォルダー
  const [stale] = useState(() => {
    const shown = new Set<string>();
    const show = (path: string) => {
      const rows = files.listings.get(path);
      if (rows === undefined) return;
      shown.add(path);
      for (const { id: row, data } of rows) {
        tree.getItemInstance(row).updateCachedData(data, true);
        if (files.expanded.includes(row)) show(row);
      }
      tree.getItemInstance(path).updateCachedChildrenIds(
        rows.map((row) => row.id),
        true,
      );
    };
    show(ROOT);
    return shown;
  });
  /** フォルダーの一覧を読み直してから、その中の、まだ読み直していないフォルダーへ進む。上から読むので、消えたフォルダーは読まない */
  const readAgain = async (path: string): Promise<void> => {
    stale.delete(path);
    await tree.getItemInstance(path).invalidateChildrenIds(files.listings.has(path));
    for (const { id: row } of files.listings.get(path) ?? []) if (stale.has(row)) void readAgain(row);
  };
  const reload = () => {
    for (const path of new Set([...(stale.has(ROOT) ? [ROOT] : []), ...failed])) void readAgain(path);
  };
  // つながったら、前に読んだままの一覧と、読めなかった一覧を読み直す
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (linked) reloadRef.current();
  }, [linked]);
  return reload;
}

/** ファイルの名前が変わったら、ツリーを新しい名前に合わせる */
function useRenamedRow({ tree, mainRow }: RepositoryTree, files: SessionFiles): void {
  const open = openFilesOf(files);
  // 名前を変えたら、そのファイルのあるフォルダーだけを読み直す。変えた行を選んでいたら、新しい行を選び直す
  const onRenamed = useEffectEvent(async (from: string, to: string) => {
    const { repo, path } = splitEditorPath(to);
    const at = to.lastIndexOf("/");
    const isMainRoot = repo === null && !path.includes("/");
    const parent = isMainRoot ? (files.getState().others.length === 0 ? ROOT : mainRow) : to.slice(0, at);
    const wasChosen = tree.getState().focusedItem === from;
    // まだ開いていないフォルダーは、開くときに読む
    if (parent !== ROOT && !tree.getItems().some((item) => item.getId() === parent)) return;
    await tree.getItemInstance(parent).invalidateChildrenIds(true);
    if (!wasChosen || !tree.getItems().some((item) => item.getId() === to)) return;
    tree.getItemInstance(to).setFocused();
    // ダイアログは前の行へフォーカスを返すので、その行が消えるか消える前なら、新しい行へ移す。本文などにあるフォーカスは動かさない
    const active = document.activeElement;
    if (active === document.body || active?.closest(".nd-files-tree") != null) tree.updateDomFocus();
  });
  useEffect(() => open.onRenamed((from, to) => void onRenamed(from, to)), [open]);
}

/**
 * リポジトリのツリー。フォルダーを開いたときに、その中の一覧だけを読む。閉じて開き直すと、読み直す。
 * 前に読んだツリーがあれば、それを先に出し、つながったら読み直して替える。
 * リポジトリが 2 つ以上あれば、一番上にリポジトリの行を並べ、主リポジトリ（main）だけを開いて始める
 */
function FileTree({ files, main, linked, changed, renameBlock, onOpen }: { files: SessionFiles; main: string; linked: boolean; changed: ReadonlySet<string>; renameBlock: MessageKey | null; onOpen: OpenFile }) {
  const { t } = useI18n();
  const id = useId();
  // 名前を変えるダイアログを開いているファイル
  const [renaming, setRenaming] = useState<string | null>(null);
  const repository = useRepositoryTree({ files, main, onOpen });
  const { tree, failed } = repository;
  const reload = useReread(repository, files, linked);
  useRenamedRow(repository, files);

  /** その行を選び、名前を変えるダイアログを開く */
  const startRename = (path: string) => {
    tree.getItemInstance(path).setFocused();
    setRenaming(path);
  };

  const items = tree.getItems();
  const isLoading = tree.getItemInstance(ROOT).isLoading();
  return (
    <div className="nd-files">
      {failed.length === 0 || !linked ? null : (
        <p className="nd-note" role="status" data-part="files-failed">
          {t("local.files.listFailed")} <Button onClick={reload}>{t("common.retry")}</Button>
        </p>
      )}
      {items.length > 0 ? null : isLoading ? <Loading /> : failed.length > 0 ? null : <p className="nd-note">{t("local.files.empty")}</p>}
      <div {...tree.getContainerProps(t("local.files.tree"))} className="nd-files-tree" aria-busy={isLoading}>
        {items.map((item) => (
          <FileRow
            key={item.getId()}
            item={item}
            labelId={`${id}-${item.getItemMeta().index}`}
            isChosen={tree.getState().focusedItem === item.getId()}
            isChanged={changed.has(item.getId())}
            renameBlock={renameBlock}
            onOpen={onOpen}
            onRename={startRename}
          />
        ))}
      </div>
      {renaming === null ? null : <RenameFileDialog open={openFilesOf(files)} path={renaming} block={renameBlock} onClose={() => setRenaming(null)} />}
    </div>
  );
}

type FileRowProps = { item: ItemInstance<TreeEntry>; labelId: string; isChosen: boolean; isChanged: boolean; renameBlock: MessageKey | null; onOpen: OpenFile; onRename: (path: string) => void };

/** ツリーの 1 行 */
function FileRow({ item, labelId, isChosen, isChanged, renameBlock, onOpen, onRename }: FileRowProps) {
  const { t } = useI18n();
  const path = item.getId();
  const { kind } = item.getItemData();
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // 行の「⋯」のメニューで押したキーは、メニューに任せる
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.currentTarget.click();
    } else if (isRenameKey(event) && kind === "file") {
      event.preventDefault();
      if (renameBlock === null) onRename(path);
    }
  };
  return (
    // 行の中に「⋯」のボタンを置くので、行はボタンにしない
    <div
      {...item.getProps()}
      className="nd-files-row"
      data-chosen={isChosen}
      style={{ paddingInlineStart: `calc(var(--space-2) + ${item.getItemMeta().level} * var(--space-3))` }}
      title={editorPathLabel(path)}
      // 名前は見えている文字から作らせ（WCAG 2.5.3）、「⋯」を含めない
      aria-label={undefined}
      aria-labelledby={labelId}
      onKeyDown={onKeyDown}
      aria-disabled={kind === "file" || kind === "directory" ? undefined : true}
      onDoubleClick={() => (kind === "file" ? onOpen(path, null, false) : undefined)}
      data-file-kind={kind}
      data-file={path}
    >
      <span className="nd-files-mark" aria-hidden="true">
        {item.isFolder() ? (item.isExpanded() ? "▾" : "▸") : ""}
      </span>
      <span className="nd-files-label" id={labelId}>
        <span className="nd-files-name">{item.getItemName()}</span>{" "}
        {isChanged ? <span className="nd-files-changed">{t("local.files.changed")}</span> : null}
        {kind === "missing" ? <span className="nd-files-missing">{t("local.files.notCloned")}</span> : null}
        {kind === "outside" ? <span className="nd-visually-hidden">{t("local.files.outside")}</span> : null}
      </span>
      {kind === "file" ? <RowMenu path={path} name={item.getItemName()} renameBlock={renameBlock} onRename={() => onRename(path)} /> : null}
    </div>
  );
}

/** ファイルの行の「⋯」。ここで押しても、行は開かない */
function RowMenu({ path, name, renameBlock, onRename }: { path: string; name: string; renameBlock: MessageKey | null; onRename: () => void }) {
  const { t } = useI18n();
  return (
    <span className="nd-files-menu" onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
      <Menu
        // 文字の「⋯」にすると、行に見えている文字と、行の読み上げの名前が食い違う（WCAG 2.5.3）
        label={
          <Icon>
            <path d="M5 12h.01M12 12h.01M19 12h.01" />
          </Icon>
        }
        name={t("local.files.actionsOf", { name })}
        closeOutside
      >
        {(close) => (
          <MenuGroup>
            <MenuItem
              icon="edit"
              keys={RENAME_KEYS}
              reason={renameBlock === null ? null : t(renameBlock)}
              onSelect={() => {
                close();
                onRename();
              }}
            >
              {t("local.editor.rename.open")}
            </MenuItem>
            <MenuCopy text={splitEditorPath(path).path} labelKey="local.editor.menu.copyPath" shownKey="local.editor.menu.copyPath" />
          </MenuGroup>
        )}
      </Menu>
    </span>
  );
}

/** 打ち終えてから探し始めるまでの長さ */
const TYPING_WAIT_MS = 300;

type Results = { readonly query: string; readonly found: readonly EditorFileMatch[] | readonly string[] | null };

/** 1 つの欄の探した結果。打ち終えるのを待って探し、つなぎ直したときも探し直す。found が null なら探せなかった */
function useFound(files: SessionFiles, op: "find" | "grep", query: string, linked: boolean): Results | null {
  const [results, setResults] = useState<Results | null>(null);
  const asked = query.trim();
  useEffect(() => {
    if (!linked || asked === "") return;
    let isCurrent = true;
    const timer = setTimeout(() => {
      void files.request({ op, query: asked }).then((reply) => {
        if (!isCurrent) return;
        setResults({ query: asked, found: reply.ok && "paths" in reply ? reply.paths : reply.ok && "matches" in reply ? reply.matches : null });
      });
    }, TYPING_WAIT_MS);
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
  }, [files, op, asked, linked]);
  // 前の文の結果を、今の文の結果として出さない
  return results?.query === asked ? results : null;
}

/** 検索の結果の 1 ファイル。行が無ければ、名前だけが当たった */
type FoundFile = { readonly path: string; readonly lines: readonly EditorFileMatch[] };

const isMatch = (one: EditorFileMatch | string): one is EditorFileMatch => typeof one !== "string";

/** 結果をファイルごとにまとめる */
function filesOf(found: readonly (EditorFileMatch | string)[]): readonly FoundFile[] {
  const lines = new Map<string, EditorFileMatch[]>();
  for (const one of found) {
    const path = isMatch(one) ? one.path : one;
    lines.set(path, [...(lines.get(path) ?? []), ...(isMatch(one) ? [one] : [])]);
  }
  return [...lines].map(([path, matches]) => ({ path, lines: matches }));
}

/** 結果のファイルを、リポジトリごとに分ける。主リポジトリ（main）が先に並ぶ。リポジトリが 1 つだけなら（main が null）、分けずに 1 つで返す */
function byRepository(found: readonly FoundFile[], main: string | null): readonly { readonly repo: string | null; readonly files: readonly FoundFile[] }[] {
  const groups = new Map<string | null, FoundFile[]>();
  for (const file of found) {
    const repo = splitEditorPath(file.path).repo ?? main;
    groups.set(repo, [...(groups.get(repo) ?? []), file]);
  }
  return [...groups].map(([repo, files]) => ({ repo, files }));
}

/** ファイルの名前と中身の検索。2 つの欄の結果を、欄ごとに出す */
function FileSearch({ files, linked, main, name, onOpen }: { files: SessionFiles; linked: boolean; main: string | null; name: string | null; onOpen: OpenFile }) {
  const { t } = useI18n();
  const [queries, setQueries] = useState(files.queries);
  const change = (part: Partial<typeof queries>) => {
    files.queries = { ...queries, ...part };
    setQueries(files.queries);
  };
  const input = useRef<HTMLInputElement>(null);
  const fileSearch = useContext(FileSearchContext);
  // スマートフォンの幅で、エディターのメニューから開いたか
  const isNameAsked = (useLocation().state as { focusName?: unknown } | null)?.focusName === true;
  // エディターの Ctrl P と検索・コマンドから開かれたら、名前の欄へフォーカスを移す
  useEffect(() => {
    if (fileSearch?.take() === true || isNameAsked) input.current?.focus();
  }, [fileSearch, isNameAsked]);
  return (
    <div className="nd-files">
      <div className="nd-files-fields">
        <input ref={input} type="search" autoComplete="off" spellCheck={false} maxLength={EDITOR_FILE_LIMITS.maxQueryChars} aria-label={t("local.files.name")} placeholder={t("local.files.name")} value={queries.find} onChange={(event) => change({ find: event.target.value })} />
        <input type="search" autoComplete="off" spellCheck={false} maxLength={EDITOR_FILE_LIMITS.maxQueryChars} aria-label={t("local.files.content")} placeholder={t("local.files.content")} value={queries.grep} onChange={(event) => change({ grep: event.target.value })} />
        {name === null ? null : <p className="nd-note">{t("local.files.only", { name })}</p>}
      </div>
      <SearchResults files={files} op="find" query={queries.find} linked={linked} main={main} onOpen={onOpen} />
      <SearchResults files={files} op="grep" query={queries.grep} linked={linked} main={main} onOpen={onOpen} />
    </div>
  );
}

const RESULT_TITLES = { find: "local.files.name", grep: "local.files.content" } as const;

/** 1 つの欄の結果。行を押すとその行を、名前を押すとそのファイルを開く */
function SearchResults({ files, op, query, linked, main, onOpen }: { files: SessionFiles; op: "find" | "grep"; query: string; linked: boolean; main: string | null; onOpen: OpenFile }) {
  const { t } = useI18n();
  const results = useFound(files, op, query, linked);
  const found = results?.found ?? null;
  const byFile = useMemo(() => filesOf(found ?? []), [found]);
  if (query.trim() === "") return null;
  const count = found?.length ?? 0;
  const groups = byRepository(byFile, main);
  // 上限はリポジトリごとなので、どれか 1 つが達したら、続きがありうる
  const isFull = groups.some((group) => group.files.reduce((sum, { lines }) => sum + Math.max(1, lines.length), 0) >= EDITOR_FILE_LIMITS.maxResults);
  const status =
    results === null ? t("local.files.searching") : found === null ? t("local.files.searchFailed") : count === 0 ? t("local.files.noMatch") : isFull ? t("local.files.foundMax", { count }) : t("local.files.found", { count });
  const button = (path: string, line: number | null, content: ReactNode) => (
    <button type="button" className="nd-files-hit" title={line === null ? editorPathLabel(path, main) : `${editorPathLabel(path, main)}:${line}`} onClick={() => onOpen(path, line, true)} onDoubleClick={() => onOpen(path, line, false)}>
      {content}
    </button>
  );
  return (
    <section className="nd-files-results" aria-label={t("local.files.resultsOf", { field: t(RESULT_TITLES[op]) })} data-results={op}>
      <p className="nd-note" role="status">
        {t(RESULT_TITLES[op])}: {status}
      </p>
      {groups.map((group) => (
        <Fragment key={group.repo}>
          {group.repo === null ? null : (
            <h3 className="nd-files-repo" title={group.repo}>
              {shortRepository(group.repo)}
            </h3>
          )}
          <ul>
            {group.files.map(({ path, lines }) => (
              <li key={path} data-file={path}>
                {button(path, lines[0]?.line ?? null, <b>{splitEditorPath(path).path}</b>)}
                {lines.length === 0 ? null : (
                  <ul>
                    {lines.map((match) => (
                      <li key={match.line}>
                        {button(
                          path,
                          match.line,
                          <code>
                            {match.line}: {match.text.trim()}
                          </code>,
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </Fragment>
      ))}
    </section>
  );
}
