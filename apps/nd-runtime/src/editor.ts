import type { localSessionStateKind } from "@nd-factory/contracts/rows/local";
import type { z } from "zod";
import { SCRIPT } from "./session-containers.ts";

// セッションのエディター（docs/nd-factory/detail/session-editor.md の「コンテナの中」「AI が編集しているファイル」）の、コンテナへの打ち方。
// code-server の起動の引数と、標準入出力とソケットの橋渡しは session.sh の editor にあり、ここは docker の引数を組むだけである

/** 拡張機能を入れる先（Open VSX）。Microsoft の Marketplace は、利用規約で VS Code 以外から使えない */
const EDITOR_EXTENSIONS_GALLERY = JSON.stringify({
  serviceUrl: "https://open-vsx.org/vscode/gallery",
  itemUrl: "https://open-vsx.org/vscode/item",
  resourceUrlTemplate: "https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}",
});

/**
 * エディターの接続 1 本の docker の引数。接続ごとに 1 本打ち、標準入出力が code-server のソケットへつながる。
 * コンテナの引数（ポートの公開なし・--cap-drop ALL・no-new-privileges）は変えず、exec に渡す環境変数は EXTENSIONS_GALLERY だけにする
 */
export function editorExecArgs(container: string, repository: string): string[] {
  return ["exec", "--interactive", "--env", `EXTENSIONS_GALLERY=${EDITOR_EXTENSIONS_GALLERY}`, container, ...SCRIPT, "editor", repository];
}

type ConversationState = z.infer<typeof localSessionStateKind>;

/** 会話が作業中（working）の間は読むだけにする。待機中・要対応・終わった会話は編集できる */
export const editorReadonly = (state: ConversationState): boolean => state === "working";

/** 読むだけの切り替えの docker の引数 */
export function editorReadonlyArgs(container: string, state: ConversationState): string[] {
  return ["exec", container, ...SCRIPT, "editor-readonly", editorReadonly(state) ? "on" : "off"];
}
