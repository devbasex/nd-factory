import { defaultKeymap, history, historyKeymap, redo, redoDepth, selectAll, undo, undoDepth } from "@codemirror/commands";
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension, type Text } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type ViewUpdate } from "@codemirror/view";
import { tags } from "@lezer/highlight";

// エディターのパネルの本文（CodeMirror 6。docs/nd-factory/detail/session-editor.md の「軽いエディターに替える」）。
// 色は配色テーマのトークン（CSS の変数）だけで付け、テーマを替えると描き直さずに変わる。言語の色分けは、ファイルの名前から遅れて読む

/** 色分け。色はトークンの code の色で、テーマごとに tokens.generated.css が替える */
const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.controlKeyword], color: "var(--color-code-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--color-code-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--color-code-number)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "var(--color-code-comment)", fontStyle: "italic" },
  { tag: [tags.function(tags.variableName), tags.typeName, tags.className, tags.heading, tags.tagName], color: "var(--color-code-title)" },
  { tag: [tags.deleted, tags.invalid], color: "var(--color-code-deletion)" },
  { tag: tags.link, color: "var(--color-link)", textDecoration: "underline" },
  { tag: tags.strong, fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
]);

/** 地・文字・選択などの色。どれもトークンの変数で、ライトとダークで値が替わる */
const theme = EditorView.theme({
  "&": { color: "var(--color-text)", backgroundColor: "var(--color-surface)", fontSize: "var(--font-size-body)", blockSize: "100%" },
  ".cm-scroller": { fontFamily: "var(--font-family-mono)", lineHeight: "1.6" },
  ".cm-content": { caretColor: "var(--color-text)" },
  ".cm-cursor, .cm-dropCursor": { borderInlineStartColor: "var(--color-text)" },
  "&.cm-focused": { outline: "2px solid var(--color-focus)", outlineOffset: "-2px" },
  ".cm-gutters": { backgroundColor: "var(--color-side)", color: "var(--color-muted)", borderInlineEnd: "1px solid var(--color-border)" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--color-hover)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--color-selected)" },
  ".cm-searchMatch": { backgroundColor: "var(--color-tone-stopped-bg)" },
  ".cm-panels": { backgroundColor: "var(--color-side)", color: "var(--color-text)" },
  ".cm-panels input, .cm-panels button": { color: "var(--color-text)", backgroundColor: "var(--color-surface)" },
});

/** 読むだけと書けるを切り替える部品。会話が作業中の間は読むだけにする */
export const readOnlyPart = new Compartment();
/** 言語の色分けの部品。ファイルの名前から遅れて読む */
export const languagePart = new Compartment();

/** 本文の読み上げの名前の部品。ファイルの名前を変えると替わる */
const labelPart = new Compartment();
const labelOf = (label: string): Extension => EditorView.contentAttributes.of({ "aria-label": label });
/** 本文の読み上げの名前を替える。同じなら何もしない */
export function setLabel(view: EditorView, label: string): void {
  if (view.contentDOM.getAttribute("aria-label") !== label) view.dispatch({ effects: labelPart.reconfigure(labelOf(label)) });
}

/** 読むだけの間も本文がフォーカスを受けられるようにし、コピー・すべて選択・検索のキーを効かせる */
export const readOnlyOf = (readOnly: boolean): Extension => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly), readOnly ? EditorView.contentAttributes.of({ tabindex: "0" }) : []];

/** 読むだけと書けるを切り替える。検索の欄を開いたまま読むだけになったら、欄の中の置換も押せなくする（読むだけの間に開いた検索の欄には、置換が無い） */
export function setReadOnly(view: EditorView, readOnly: boolean): void {
  view.dispatch({ effects: readOnlyPart.reconfigure(readOnlyOf(readOnly)) });
  for (const control of view.dom.querySelectorAll<HTMLInputElement | HTMLButtonElement>(".cm-search :is([name=replace], [name=replaceAll])")) control.disabled = readOnly;
}

/** メニューから呼ぶ、キーと同じ命令 */
export const editorCommands = { undo, redo, selectAll, find: openSearchPanel } as const;
export const canUndo = (state: EditorState): boolean => undoDepth(state) > 0;
export const canRedo = (state: EditorState): boolean => redoDepth(state) > 0;

/** 写す文と、切り取りで消す範囲。選んでいなければ、キーと同じくカーソルのある行 */
function pickedOf(state: EditorState): { readonly text: string; readonly from: number; readonly to: number } {
  const { from, to, empty } = state.selection.main;
  if (!empty) return { text: state.sliceDoc(from, to), from, to };
  const line = state.doc.lineAt(from);
  return { text: line.text, from: line.from, to: Math.min(state.doc.length, line.to + 1) };
}

/** 選んだ所をクリップボードへ写す。写せなければ false */
export async function copyPicked({ state }: EditorView): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(pickedOf(state).text);
    return true;
  } catch {
    return false;
  }
}

/** 選んだ所を切り取る。写せなければ、本文を消さずに false。写す間に本文が変わるか読むだけになっても、消さない */
export async function cutPicked(view: EditorView): Promise<boolean> {
  const { state } = view;
  if (!(await copyPicked(view))) return false;
  const { from, to } = pickedOf(state);
  if (view.state.doc === state.doc && !view.state.readOnly) view.dispatch({ changes: { from, to }, scrollIntoView: true, userEvent: "delete.cut" });
  return true;
}

/** クリップボードの文を貼り付ける。ブラウザーが断ったか、読む口が無ければ false */
export async function pasteText(view: EditorView): Promise<boolean> {
  let text: string;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    return false;
  }
  if (!view.state.readOnly) view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: "input.paste" });
  return true;
}

/** 1 つのファイルの本文の状態を作る。onSave は Ctrl S（Mac は ⌘ S）で呼び、onUpdate は状態が替わるたび（検索の欄を開いたときなども）に呼ぶ */
export function codeState(doc: string, options: { readonly readOnly: boolean; readonly onSave: () => void; readonly onUpdate: (update: ViewUpdate) => void; readonly label: string }): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      drawSelection(),
      history(),
      search({ top: true }),
      highlightSelectionMatches(),
      syntaxHighlighting(highlight),
      theme,
      keymap.of([{ key: "Mod-s", preventDefault: true, run: () => (options.onSave(), true) }, ...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      labelPart.of(labelOf(options.label)),
      EditorView.updateListener.of((update) => {
        if (update.state !== update.startState) options.onUpdate(update);
      }),
      readOnlyPart.of(readOnlyOf(options.readOnly)),
      languagePart.of([]),
    ],
  });
}

/** 差分の 2 つの面の本文の拡張。色はほかの本文と同じ。onDoc を渡した面は書け、変わるたびに今の中身を渡す */
export function mergeSideExtensions(label: string, onDoc: ((doc: Text) => void) | null): Extension {
  return [
    EditorView.updateListener.of((update) => {
      if (update.docChanged) onDoc?.(update.state.doc);
    }),
    lineNumbers(), syntaxHighlighting(highlight), theme, EditorView.contentAttributes.of({ "aria-label": label }),
    readOnlyOf(onDoc === null),
  ];
}

/** ファイルの名前に合う言語の色分けを読む。合う言語が無ければ null */
export async function languageOf(path: string): Promise<Extension | null> {
  const found = LanguageDescription.matchFilename(languages, path.slice(path.lastIndexOf("/") + 1));
  return found === null ? null : await found.load();
}

/** その行へカーソルを置き、本文の欄の真ん中へ送る。行の数を超えれば最後の行 */
export function goToLine(view: EditorView, line: number): void {
  const doc = view.state.doc;
  const at = doc.line(Math.min(Math.max(1, line), doc.lines));
  view.dispatch({ selection: { anchor: at.from }, effects: EditorView.scrollIntoView(at.from, { y: "center" }) });
}
