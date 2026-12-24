import type { EditorFilePlace } from "@nd-factory/core/editor-relay";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";

// セッションのエディターのパネル（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）の、開けないときの理由と次の操作の決め方。
// 描く側（editor-panel.tsx）は、ここで決めた理由を出すだけにする

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

/**
 * 開けない理由。others は自分の PC のセッションでない、outside は nd-factory の外で始めたセッション、dropped は開いた後に中継が切れて戻らない、failed はほかの理由で開けない。
 * others と outside は、サイドバーの作業場所と検索だけが出す（会話はエディターの入口を出さない）
 */
export type EditorBlock = "others" | "outside" | "stopped" | "disconnected" | "outdated" | "memory" | "dropped" | "unavailable" | "failed";
/** 理由に添える次の操作。resume は「再開」、machine はマシンの設定、steps は nd ランタイムの更新の手順、force は「それでも開く」、reconnect は「つなぎ直す」、retry は開き直す */
type EditorNext = "resume" | "machine" | "steps" | "force" | "reconnect" | "retry" | null;

/** 理由ごとの、出す文と次の操作 */
export const EDITOR_BLOCKS: Readonly<Record<EditorBlock, { readonly message: MessageKey; readonly next: EditorNext }>> = {
  others: { message: "local.editor.blocks.others", next: null },
  outside: { message: "local.editor.blocks.outside", next: null },
  stopped: { message: "local.editor.blocks.stopped", next: "resume" },
  disconnected: { message: "local.editor.blocks.disconnected", next: "machine" },
  outdated: { message: "local.editor.blocks.outdated", next: "steps" },
  memory: { message: "local.editor.blocks.memory", next: "force" },
  dropped: { message: "local.editor.blocks.dropped", next: "reconnect" },
  unavailable: { message: "local.editor.blocks.unavailable", next: null },
  failed: { message: "local.editor.blocks.failed", next: "retry" },
};

/** 開く前にフロントが知らせる空きのメモリの下限（docs/nd-factory/detail/session-editor.md の「メモリ」） */
const EDITOR_MEMORY_MIN_BYTES = 1.5 * 1024 ** 3;

/** 開いた後に中継が切れてから、つながらないと出すまでの長さ */
export const EDITOR_DROP_WAIT_MS = 30_000;

/** パネルを開いている間に、結んだ接続の期限（15 分）を延ばす間隔（session-editor.md の「接続チケット」） */
export const EDITOR_EXTEND_INTERVAL_MS = 10 * 60_000;

/**
 * 開く前に分かる、開けない理由。セッションのコンテナが動いていない・マシンとつながっていないか一時停止中・空きのメモリが足りない（人が「それでも開く」を押していなければ）。
 * どれにも当たらなければ null
 */
export function editorBlockOf(container: Pick<ContainerRow, "state">, machine: Pick<MachineRow, "state" | "paused" | "free_memory_bytes"> | null, memoryConfirmed: boolean): EditorBlock | null {
  if (container.state !== "running") return "stopped";
  if (machine === null || machine.state !== "online" || machine.paused) return "disconnected";
  if (!memoryConfirmed && machine.free_memory_bytes !== null && machine.free_memory_bytes < EDITOR_MEMORY_MIN_BYTES) return "memory";
  return null;
}

/** 開く操作（session_editors.open）が断った理由の、パネルに出す理由 */
const REFUSED: Readonly<Record<string, EditorBlock>> = {
  state_mismatch: "stopped",
  containers_unavailable: "disconnected",
  runtime_outdated: "outdated",
  editors_unavailable: "unavailable",
};

export const blockOfRefusal = (reason: string | undefined): EditorBlock => (reason === undefined ? "failed" : (REFUSED[reason] ?? "failed"));

/** 開いた作業場所の知らせ。実行の作業場所を求めたのにメインの作業場所を開いたときは、差分の版と違いうることを出す */
export function placeNoteOf(issue: number | null, place: EditorFilePlace | null): MessageKey | null {
  if (place === null) return "local.editor.openFailed";
  return issue !== null && place === "main" ? "local.editor.mainPlace" : null;
}
