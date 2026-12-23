import { type EditorFileTarget, editorFileTarget } from "@nd-factory/core/editor-relay";
import { createContext, type ReactNode, useContext } from "react";
import { useI18n } from "../../i18n/context.ts";

// 会話・判断資料の根拠・承認資料の差分のファイルの名前から、エディターのパネルでその行を開く入口（docs/nd-factory/detail/web-screens.md の「エディターのパネル」）。
// 開けるのは、会話のページがエディターを開ける（持ち主のセッションのコンテナで、幅が 640 px 以上）ときだけで、そのほかは null を渡し、今までどおり GitHub だけを開く

export type EditorOpener = (target: EditorFileTarget) => void;

export const EditorOpenerContext = createContext<EditorOpener | null>(null);

/** 根拠の `ファイル名:行`（`:行-行` も受ける）か `ファイル名` を、開くファイルと行にする。行が無ければ 1 行目 */
export function fileRefOf(ref: string, issue: number | null = null): EditorFileTarget | null {
  const match = /^(.+?)(?::(\d{1,7})(?:-\d{1,7})?)?$/.exec(ref.trim());
  if (match === null) return null;
  return editorFileTarget({ path: match[1], line: match[2] === undefined ? 1 : Number(match[2]), issue });
}

/**
 * 差分の、ファイルの名前の行（`+++ b/<ファイル>`）の位置ごとの、開くファイルと行。行は、そのファイルの最初の塊の変更後の始まり。
 * 消したファイル（`+++ /dev/null`）は開けないので含めない
 */
export function diffFileTargets(diff: string, issue: number | null): ReadonlyMap<number, EditorFileTarget> {
  const lines = diff.split("\n");
  const out = new Map<number, EditorFileTarget>();
  lines.forEach((line, index) => {
    if (!line.startsWith("+++ b/")) return;
    const hunk = lines.slice(index + 1).find((next) => next.startsWith("@@ ") || next.startsWith("diff --git "));
    const start = hunk === undefined ? null : /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(hunk);
    const target = editorFileTarget({ path: line.slice("+++ b/".length), line: Math.max(1, Number(start?.[1] ?? 1)), issue });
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
