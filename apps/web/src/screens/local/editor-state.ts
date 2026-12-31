import { editorPathOf, splitEditorPath } from "@nd-factory/core/editor-files";
import type { EditorFilePlace, EditorFileTarget } from "@nd-factory/core/editor-relay";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";

// セッションのエディターのパネル（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）の、開けないときの理由と次の操作の決め方。
// 描く側（editor-panel.tsx）は、ここで決めた理由を出すだけにする

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

/**
 * 開けない理由。others は自分の PC のセッションでない、outside は nd-factory の外で始めたセッション、unregistered はリポジトリをプロジェクトに登録していない、dropped は開いた後に中継が切れて戻らない、failed はほかの理由で開けない。
 * others と outside は、サイドバーのリポジトリと検索だけが出す（会話はエディターの入口を出さない）
 */
export type EditorBlock = "others" | "outside" | "stopped" | "disconnected" | "outdated" | "unregistered" | "dropped" | "unavailable" | "failed";
/** 理由に添える次の操作。resume は「再開」、machine はマシンの設定、steps は nd ランタイムの更新の手順、register はリポジトリの登録、reconnect は「つなぎ直す」、retry は開き直す */
export type EditorNext = "resume" | "machine" | "steps" | "register" | "reconnect" | "retry" | null;

/** 理由ごとの、出す文と次の操作 */
export const EDITOR_BLOCKS: Readonly<Record<EditorBlock, { readonly message: MessageKey; readonly next: EditorNext }>> = {
  others: { message: "local.editor.blocks.others", next: null },
  outside: { message: "local.editor.blocks.outside", next: null },
  stopped: { message: "local.editor.blocks.stopped", next: "resume" },
  disconnected: { message: "local.editor.blocks.disconnected", next: "machine" },
  outdated: { message: "local.editor.blocks.outdated", next: "steps" },
  unregistered: { message: "errors.reason.repo_not_in_project", next: "register" },
  dropped: { message: "local.editor.blocks.dropped", next: "reconnect" },
  unavailable: { message: "local.editor.blocks.unavailable", next: null },
  failed: { message: "local.editor.blocks.failed", next: "retry" },
};

/** 開いた後に中継が切れてから、つながらないと出すまでの長さ */
export const EDITOR_DROP_WAIT_MS = 30_000;

/** パネルを開いている間に、結んだ接続の期限（15 分）を延ばす間隔（session-editor.md の「接続チケット」） */
export const EDITOR_EXTEND_INTERVAL_MS = 10 * 60_000;

/** 使う部品が無くなってから、接続を残しておく長さ（side-files.md）。期限の 15 分と、中継の無通信の上限の 10 分より短くする */
export const EDITOR_LINGER_MS = 3 * 60_000;

/**
 * 開く前に分かる、開けない理由。セッションのコンテナが動いていない・マシンとつながっていないか一時停止中。
 * どれにも当たらなければ null
 */
export function editorBlockOf(container: Pick<ContainerRow, "state">, machine: Pick<MachineRow, "state" | "paused"> | null): EditorBlock | null {
  if (container.state !== "running") return "stopped";
  if (machine === null || machine.state !== "online" || machine.paused) return "disconnected";
  return null;
}

/** 開く操作（session_editors.open）が断った理由の、パネルに出す理由 */
const REFUSED: Readonly<Record<string, EditorBlock>> = {
  state_mismatch: "stopped",
  containers_unavailable: "disconnected",
  runtime_outdated: "outdated",
  repo_not_in_project: "unregistered",
  editors_unavailable: "unavailable",
};

export const blockOfRefusal = (reason: string | undefined): EditorBlock => (reason === undefined ? "failed" : (REFUSED[reason] ?? "failed"));

/** 開いた作業場所の知らせ。実行の作業場所を求めたのにメインの作業場所を開いたときは、差分の版と違いうることを出す */
export function placeNoteOf(issue: number | null, place: EditorFilePlace | null): MessageKey | null {
  if (place === null) return "local.editor.openFailed";
  return issue !== null && place === "main" ? "local.editor.mainPlace" : null;
}

/** ファイルの場所の書き方。サブリポジトリのファイルと、リポジトリが 2 つ以上あるときの主リポジトリ（main）のファイルには、リポジトリの名前を付ける */
export function editorPathLabel(path: string, main: string | null = null): string {
  const { repo, path: inner } = splitEditorPath(path);
  const name = repo ?? main;
  return name === null ? path : inner === "" ? name : `${name}: ${inner}`;
}

/** リポジトリの短い名前（owner を除く） */
export const shortRepository = (repo: string): string => repo.slice(repo.lastIndexOf("/") + 1);

/** ファイルの名前 */
export const fileNameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** own を others のどれとも見分けられる所までの、後ろからのフォルダーの名前。作業場所の根なら `./` */
function folderHint(own: readonly string[], others: readonly (readonly string[])[]): string {
  if (own.length === 0) return "./";
  const tail = (folders: readonly string[], n: number): string => folders.slice(-n).join("/");
  let n = 1;
  while (n < own.length && others.some((one) => tail(one, n) === tail(own, n))) n += 1;
  return tail(own, n);
}

/** 見分けるファイル。session はセッションを指す鍵、sessionName はその名前（まだ分からなければ null） */
type NamedFile = { readonly id: string; readonly path: string; readonly session: string; readonly sessionName: string | null };

/**
 * 同じ名前のファイルが並んだときだけ、名前の後ろに添える見分け（id から引く）。違うフォルダーと、違う作業場所（main はメインの作業場所の呼び名、実行の作業場所は `#番号`）と、違うセッションの名前を、この順に「·」でつなぐ。
 * フォルダーと作業場所は、同じセッションの中で違うときだけ添える。リポジトリの違いは、タブがいつも出すリポジトリの名前で見分ける
 */
export function fileTabHints(named: readonly NamedFile[], main: string): ReadonlyMap<string, string> {
  const files = named.map((file) => {
    const { path: inner } = splitEditorPath(file.path);
    const [, run = null, rest = inner] = /^\.worktrees\/run\/(\d+)\/(.+)$/.exec(inner) ?? [];
    return { ...file, name: fileNameOf(rest), place: run === null ? main : `#${run}`, folders: rest.split("/").slice(0, -1) };
  });
  return new Map(
    files.flatMap((file) => {
      const same = files.filter(({ id, name }) => id !== file.id && name === file.name);
      const beside = same.filter(({ session }) => session === file.session);
      const others = beside.map(({ folders }) => folders).filter((folders) => folders.join("/") !== file.folders.join("/"));
      const hints = [
        ...(others.length === 0 ? [] : [folderHint(file.folders, others)]),
        ...(beside.some(({ place }) => place !== file.place) ? [file.place] : []),
        ...(same.length > beside.length && file.sessionName !== null ? [file.sessionName] : []),
      ];
      return hints.length === 0 ? [] : [[file.id, hints.join("·")] as const];
    }),
  );
}

/** 変更を今は保存できない理由。会話が作業中・接続していない・AI が先に変えた。保存できるなら null */
export function saveBlockOf({ working, linked, conflicted }: { readonly working: boolean; readonly linked: boolean; readonly conflicted: boolean }): MessageKey | null {
  if (working) return "local.editor.close.working";
  if (!linked) return "local.editor.close.unlinked";
  return conflicted ? "local.editor.close.conflict" : null;
}

/** そのマシンの nd ランタイムが、ファイルの名前の変更を扱えるか。知らせない前の版の API でも扱えないと見る。マシンが分からなければ、つながっていない理由の方を出す */
export const takesRename = (machine: Pick<MachineRow, "editor_rename"> | null): boolean => machine === null || machine.editor_rename === true;

/** ファイルの名前を今は変えられない理由。takes は takesRename の値。変えられるなら null */
export function renameBlockOf({ takes, working, linked }: { readonly takes: boolean; readonly working: boolean; readonly linked: boolean }): MessageKey | null {
  if (!takes) return "local.editor.rename.outdated";
  if (working) return "local.editor.readonly";
  return linked ? null : "local.editor.menu.unlinked";
}

/** ファイルのタブの今の様子。isRead は中身を読めたか、diffing は差分を見ているか */
type FileSituation = Parameters<typeof saveBlockOf>[0] & Parameters<typeof renameBlockOf>[0] & { readonly isRead: boolean; readonly dirty: boolean; readonly diffing: boolean };
/** メニューの項目を押せない理由。save は保存、rename は名前の変更、write は本文を書き換える項目、view は本文を読むだけの項目。null は押せる */
type MenuBlocks = { readonly save: MessageKey | null; readonly rename: MessageKey | null; readonly write: MessageKey | null; readonly view: MessageKey | null };

/** ファイルのタブのメニューの項目を押せない理由。作業中の理由は、1 つのメニューで 1 回だけ出せるよう、どの項目も同じ文にする */
export function menuBlocksOf({ isRead, takes, working, linked, conflicted, dirty, diffing }: FileSituation): MenuBlocks {
  if (!isRead) return { save: "local.editor.menu.unread", rename: takes ? "local.editor.menu.unread" : "local.editor.rename.outdated", write: "local.editor.menu.unread", view: "local.editor.menu.unread" };
  const view = diffing ? "local.editor.menu.diffing" : null;
  const rename = renameBlockOf({ takes, working, linked }) ?? view;
  if (working) return { save: "local.editor.readonly", rename, write: "local.editor.readonly", view };
  const save = !linked ? "local.editor.menu.unlinked" : conflicted ? "local.editor.menu.conflict" : dirty ? null : "local.editor.menu.clean";
  return { save, rename, write: view, view };
}

type Candidate = { readonly path: string; readonly place: EditorFilePlace };
export type OpenPlan = { readonly issue: number | null; readonly candidates: readonly [Candidate, ...Candidate[]] };

/**
 * 開くファイルの候補と、実行の Issue。実行の Issue があれば、その作業場所を先に探す。サブリポジトリ（subs にあるもの）を指すなら、その clone の中だけを探し、
 * 主リポジトリの同じ名前のファイルを代わりに開かない。知らないリポジトリの Issue の番号は、主リポジトリの作業場所に当てない
 */
export function openPlanOf(target: Pick<EditorFileTarget, "path" | "issue" | "repo">, main: string, subs: readonly string[]): OpenPlan {
  const isSame = (one: string): boolean => one.toLowerCase() === target.repo?.toLowerCase();
  const isMain = target.repo === undefined || isSame(main);
  const sub = isMain ? undefined : subs.find(isSame);
  const issue = isMain || sub !== undefined ? target.issue : null;
  const pathIn = (path: string): string => (sub === undefined ? path : editorPathOf(sub, path));
  const inMain: Candidate = { path: pathIn(target.path), place: "main" };
  return { issue, candidates: issue === null ? [inMain] : [{ path: pathIn(`.worktrees/run/${issue}/${target.path}`), place: "worktree" }, inMain] };
}
