import { asyncDataLoaderFeature, hotkeysCoreFeature } from "@headless-tree/core";
import { useTree } from "@headless-tree/react";
import { EDITOR_FILE_LIMITS, type EditorFileEntry, type EditorFileMatch, editorPathOf, type EditorRepository, splitEditorPath } from "@nd-factory/core/editor-files";
import { Fragment, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import type { SessionIds } from "../../ui/panels.ts";
import { FileSearchContext } from "../frame/panel-dock.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { EditorBlockNotice } from "./editor-block.tsx";
import { ControlButtons, useSessionControl } from "./session-control.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { type SessionFiles, useSessionFiles } from "./editor-connection.ts";
import { editorPathLabel, shortRepository } from "./editor-state.ts";
import { containerOfRow, SESSION_CONTAINER } from "./session-list.ts";
import { sessionPath } from "./session-nav.tsx";

// サイドバーの作業場所のツリーと検索（docs/nd-factory/panel-layout.md の「作業場所と検索」）。今見ている会話のセッションに合わせ、
// ファイルを押すと、そのセッションのエディターのパネルのプレビューのタブで開く。スマートフォンの幅では、下端の帯から 1 つで開く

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
  // そのセッションのエディターのパネルを出す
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
    return <EditorBlockNotice block={block} machine={null} resume={null} onForce={() => {}} onRetry={() => {}} />;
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
    />
  );
}

/** 停止中のセッションの「再開」と、押した後の確かめと結果 */
function SideResume({ client, io, machine, container, talk }: Pick<SideFilesProps, "client" | "io"> & { machine: MachineRow; container: ContainerRow; talk: SessionIds }) {
  const feed = useContext(SessionFeedContext);
  const teamId = feed.projects.find((project) => project.project_id === container.project_id)?.team_id ?? null;
  const control = useSessionControl({ client, io, container, machine, teamId, returnTo: sessionPath(talk), reload: feed.reload, feed });
  if (control === null) return null;
  return (
    <>
      <ControlButtons control={control} only={["resume"]} />
      <ActionNotes action={control.action} online={control.online} />
      {control.resumeDialog}
      <AskDialog action={control.action} />
    </>
  );
}

type SessionSideFilesProps = Pick<SideFilesProps, "client" | "kind" | "name" | "onOpenEditor"> & { machine: MachineRow; container: ContainerRow; resume: ReactNode };

function SessionSideFiles({ client, kind, name, machine, container, resume, onOpenEditor }: SessionSideFilesProps) {
  const { files, state, block } = useSessionFiles(client, machine, container);
  // 1 度つながったら、つなぎ直す間もツリーと結果を残す
  const [wasLinked, setWasLinked] = useState(false);
  if (state.linked && !wasLinked) setWasLinked(true);
  const openFile: OpenFile = (path, line, preview) => {
    files.openFile({ target: { path, line, issue: null }, preview });
    onOpenEditor();
  };
  // リポジトリが 2 つ以上あるときの主リポジトリの名前
  const main = state.others.length === 0 ? null : container.repository;
  const isBlocked = block !== null && block !== "dropped";
  return (
    <>
      {block === null ? null : <EditorBlockNotice block={block} machine={machine} resume={resume} onForce={files.force} onRetry={files.retry} />}
      {isBlocked ? null : kind === "search" ? (
        <FileSearch files={files} linked={state.linked} main={main} name={name} onOpen={openFile} />
      ) : wasLinked ? (
        <FileTree files={files} main={container.repository} linked={state.linked} changed={state.changed} onOpen={openFile} />
      ) : (
        <Loading />
      )}
    </>
  );
}

// ツリーの根。作業場所からの相対の path と重ならない名前にする
const ROOT = "/";
/** ツリーの 1 行。missing は、まだ clone の無いリポジトリ */
type TreeEntry = { readonly name: string; readonly kind: EditorFileEntry["kind"] | "missing" };
const ROOT_ENTRY: TreeEntry = { name: "", kind: "directory" };

/** フォルダーを先に、名前の順に並べる */
const byKindAndName = (a: EditorFileEntry, b: EditorFileEntry): number => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name);

/** リポジトリの行。主リポジトリ（main）を先に並べる */
const repositoryRows = (main: string, others: readonly EditorRepository[]): { id: string; data: TreeEntry }[] =>
  [{ repo: main, cloned: true }, ...others].map(({ repo, cloned }) => ({ id: editorPathOf(repo, ""), data: { name: shortRepository(repo), kind: cloned ? "directory" : "missing" } }));

/**
 * 作業場所のツリー。フォルダーを開いたときに、その中の一覧だけを読む。閉じて開き直すと、読み直す。
 * リポジトリが 2 つ以上あれば、一番上にリポジトリの行を並べ、主リポジトリ（main）だけを開いて始める
 */
function FileTree({ files, main, linked, changed, onOpen }: { files: SessionFiles; main: string; linked: boolean; changed: ReadonlySet<string>; onOpen: OpenFile }) {
  const { t } = useI18n();
  // 一覧を読めなかったフォルダー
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
    features: [asyncDataLoaderFeature, hotkeysCoreFeature],
    state: { expandedItems },
    setExpandedItems: setExpanded,
    getItemName: (item) => item.getItemData().name,
    isItemFolder: (item) => item.getItemData().kind === "directory",
    createLoadingItemData: () => ({ name: "", kind: "other" }),
    dataLoader: {
      getItem: () => ROOT_ENTRY,
      async getChildrenWithData(parent) {
        // 主リポジトリのファイルは、作業場所からの相対の path のまま指す
        const isMain = parent === ROOT || parent === mainRow;
        const rowsOf = (entries: readonly EditorFileEntry[]) => [...entries].sort(byKindAndName).map((data) => ({ id: isMain ? data.name : `${parent}/${data.name}`, data }));
        const known = mainEntries.current;
        if (parent === mainRow && known !== null) {
          mainEntries.current = null;
          return rowsOf(known);
        }
        const reply = await files.request({ op: "list", path: isMain ? "" : parent });
        const entries = reply.ok && "entries" in reply ? reply.entries : null;
        setFailed((last) => [...last.filter((one) => one !== parent), ...(entries === null ? [parent] : [])]);
        const others = reply.ok ? (reply.others ?? []) : [];
        if (parent !== ROOT || entries === null || others.length === 0) return rowsOf(entries ?? []);
        if (!files.hasRepositories) {
          files.hasRepositories = true;
          files.expanded = [...files.expanded, mainRow];
          setExpanded(files.expanded);
        }
        if (files.expanded.includes(mainRow)) mainEntries.current = entries;
        return repositoryRows(main, others);
      },
    },
    onPrimaryAction: (item) => {
      if (item.getItemData().kind === "file") onOpen(item.getId(), null, true);
      // 開くフォルダーは、前に読んだ一覧を出したまま読み直す。初めて開くときは、部品が読む
      else if (item.isFolder() && !item.isExpanded() && item.getChildren().length > 0) void item.invalidateChildrenIds(true);
    },
  });
  const reload = () => {
    for (const path of failed) void tree.getItemInstance(path).invalidateChildrenIds();
  };
  // つなぎ直したら、読めなかった一覧を読み直す
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (linked) reloadRef.current();
  }, [linked]);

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
        {items.map((item) => {
          const path = item.getId();
          const { kind } = item.getItemData();
          return (
            <button
              {...item.getProps()}
              key={path}
              type="button"
              className="nd-files-row"
              style={{ paddingInlineStart: `calc(var(--space-2) + ${item.getItemMeta().level} * var(--space-3))` }}
              title={editorPathLabel(path)}
              // 名前は見えている文字から作らせる（WCAG 2.5.3）
              aria-label={undefined}
              aria-disabled={kind === "file" || kind === "directory" ? undefined : true}
              onDoubleClick={() => (kind === "file" ? onOpen(path, null, false) : undefined)}
              data-file-kind={kind}
              data-file={path}
            >
              <span className="nd-files-mark" aria-hidden="true">
                {item.isFolder() ? (item.isExpanded() ? "▾" : "▸") : ""}
              </span>
              <span className="nd-files-name">{item.getItemName()}</span>{" "}
              {changed.has(path) ? <span className="nd-files-changed">{t("local.files.changed")}</span> : null}
              {kind === "missing" ? <span className="nd-files-missing">{t("local.files.notCloned")}</span> : null}
              {kind === "outside" ? <span className="nd-visually-hidden">{t("local.files.outside")}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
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
  // エディターの Ctrl P と検索・コマンドから開かれたら、名前の欄へフォーカスを移す
  useEffect(() => {
    if (fileSearch?.take() === true) input.current?.focus();
  }, [fileSearch]);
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
