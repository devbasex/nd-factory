import { type EditorFileTarget, editorFileTarget } from "@nd-factory/core/editor-relay";
import { createContext, type ReactNode, useContext } from "react";
import { useI18n } from "../../i18n/context.ts";

// 会話・判断資料の根拠・承認資料の差分のファイルの名前から、エディターのパネルでその行を開く入口（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）。
// 開けるのは、会話のページがエディターを開ける（持ち主のセッションのコンテナで、幅が 640 px 以上）ときだけで、そのほかは null を渡し、今までどおり GitHub だけを開く

export type EditorOpener = (target: EditorFileTarget) => void;

export const EditorOpenerContext = createContext<EditorOpener | null>(null);

/** 実行のリポジトリ（owner/name）と Issue の番号。repo が無ければセッションの主リポジトリ、issue が無ければメインの作業場所のファイルを開く */
export type RunPlace = { readonly repo?: string; readonly issue: number | null };

const targetAt = (path: unknown, line: number, { repo, issue }: RunPlace): EditorFileTarget | null => {
  const target = editorFileTarget({ path, line, issue });
  return target === null || repo === undefined ? target : { ...target, repo };
};

/** 根拠の `ファイル名:行`（`:行-行` も受ける）か `ファイル名` を、開くファイルと行にする。行が無ければ 1 行目 */
export function fileRefOf(ref: string, run: RunPlace = { issue: null }): EditorFileTarget | null {
  const match = /^(.+?)(?::(\d{1,7})(?:-\d{1,7})?)?$/.exec(ref.trim());
  if (match === null) return null;
  return targetAt(match[1], match[2] === undefined ? 1 : Number(match[2]), run);
}

/**
 * 差分の、ファイルの名前の行（`+++ b/<ファイル>`）の位置ごとの、開くファイルと行。行は、そのファイルの最初の塊の変更後の始まり。
 * 消したファイル（`+++ /dev/null`）は開けないので含めない
 */
export function diffFileTargets(diff: string, run: RunPlace): ReadonlyMap<number, EditorFileTarget> {
  const lines = diff.split("\n");
  const out = new Map<number, EditorFileTarget>();
  lines.forEach((line, index) => {
    if (!line.startsWith("+++ b/")) return;
    const hunk = lines.slice(index + 1).find((next) => next.startsWith("@@ ") || next.startsWith("diff --git "));
    const start = hunk === undefined ? null : /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(hunk);
    const target = targetAt(line.slice("+++ b/".length), Math.max(1, Number(start?.[1] ?? 1)), run);
    if (target !== null) out.set(index, target);
  });
  return out;
}

/** ファイルの名前を、エディターのパネルでその行を開くボタンにする。開けなければ children をそのまま出す */
export function EditorFileButton({ target, children }: { target: EditorFileTarget | null; children: ReactNode }) {
  const { t } = useI18n();
  const open = useContext(EditorOpenerContext);
  if (open === null || target === null) return children;
  return (
    <button type="button" className="nd-inline nd-link-button" title={t("local.editor.openHere")} onClick={() => open(target)} data-editor-open={`${target.path}:${target.line}`}>
      {children}
    </button>
  );
}
