import { splitEditorPath } from "@nd-factory/core/editor-files";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { type RefObject, useId } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { isAppleBrowser } from "../../app/browser-environment.ts";
import { Menu, MenuCopy, MenuGroup, type MenuIcon, MenuItem, type MenuKeys } from "../../ui/menu.tsx";
import { menuKeysOf, RENAME_KEYS } from "../frame/shortcut.ts";
import { canRedo, canUndo, copyPicked, cutPicked, editorCommands, pasteText } from "./editor-code.ts";
import { closeOpenFile, isRead, type OpenFile, type OpenFiles } from "./editor-open-files.ts";
import type { menuBlocksOf } from "./editor-state.ts";

// ファイルのタブの、本文の上のメニュー（docs/nd-factory/editor-tabs.md の「メニュー」）。
// 広ければ「ファイル」「編集」「検索」の 3 つ、エディターの幅が 480 px より狭ければ「⋯ メニュー」1 つ（ui/styles/editor.css の .nd-editor-bar）、
// スマートフォンの幅では題の行の「⋯」1 つに、同じ項目を出す

/** メニューの切り取り・コピー・貼り付けができなかったことの知らせ。doc は、そのときの本文 */
export type EditorNotice = { readonly message: MessageKey; readonly values?: Readonly<Record<string, string>>; readonly doc: Text };

/** メニューの 1 項目。copy は、写した結果をメニューの中に出すので、選んでも閉じない。reason は押せない理由、disabled は理由を出さずに押せなくするか */
type Entry = CopyEntry | RunEntry;
type CopyEntry = { readonly label: MessageKey; readonly copy: string };
type RunEntry = { readonly icon: MenuIcon; readonly label: MessageKey; readonly keys?: MenuKeys; readonly reason?: MessageKey | null; readonly disabled?: boolean; readonly run: () => void };
type EntryGroup = { readonly title: MessageKey; readonly entries: readonly Entry[] };

type EditorMenuProps = {
  file: OpenFile;
  open: OpenFiles;
  blocks: ReturnType<typeof menuBlocksOf>;
  /** 本文の欄。読めていないファイルでは null */
  view: RefObject<EditorView | null>;
  isPhone: boolean;
  onFind: () => void;
  onRename: () => void;
  onNotice: (notice: EditorNotice | null) => void;
};

/** 項目のまとまり。同じ押せない理由は、初めの項目の下に 1 回だけ出し、ほかの項目は読み上げでその文を指す。titled なら見出しを出す */
function EntryGroups({ groups, titled, close }: { groups: readonly EntryGroup[]; titled: boolean; close: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const firstOf = (reason: MessageKey) => groups.flatMap((group) => group.entries).find((one) => "run" in one && one.reason === reason);
  return groups.map((group) => (
    <MenuGroup key={group.title} {...(titled ? { labelKey: group.title } : {})}>
      {group.entries.map((entry) => {
        if ("copy" in entry) return <MenuCopy key={entry.label} text={entry.copy} labelKey={entry.label} shownKey={entry.label} />;
        const { icon, label, keys, reason = null, disabled = false, run } = entry;
        const noteId = `${id}-${reason}`;
        const isFirst = reason !== null && firstOf(reason) === entry;
        return (
          <MenuItem
            key={label}
            icon={icon}
            keys={keys}
            disabled={disabled}
            reason={isFirst ? t(reason) : null}
            noteId={noteId}
            sharedReasonId={reason === null || isFirst ? undefined : noteId}
            onSelect={() => {
              close();
              run();
            }}
          >
            {t(label)}
          </MenuItem>
        );
      })}
    </MenuGroup>
  ));
}

export function EditorMenu({ file, open, blocks, view, isPhone, onFind, onRename, onNotice }: EditorMenuProps) {
  const { t } = useI18n();
  const state = isRead(file) ? file.state : null;
  const pasteKeys = menuKeysOf("V");
  /** 本文へフォーカスを戻してから行う */
  const inDoc = (run: (view: EditorView) => void) => () => {
    const shown = view.current;
    if (shown === null) return;
    onNotice(null);
    shown.focus();
    run(shown);
  };
  /** クリップボードを使う項目。できなければ知らせる */
  const withClipboard = (run: (view: EditorView) => Promise<boolean>, message: MessageKey, values?: EditorNotice["values"]) =>
    inDoc((shown) => {
      void run(shown).then((done) => {
        if (!done) onNotice({ message, doc: shown.state.doc, ...(values === undefined ? {} : { values }) });
      });
    });
  const groups: readonly EntryGroup[] = [
    {
      title: "local.editor.menu.file",
      entries: [
        { icon: "save", label: "local.editor.save", keys: menuKeysOf("S"), reason: blocks.save, run: inDoc(() => void open.save(file.path)) },
        { icon: "edit", label: "local.editor.rename.open", keys: RENAME_KEYS, reason: blocks.rename, run: onRename },
        // サブリポジトリのファイルも、そのリポジトリの作業場所からの相対の場所にする
        { label: "local.editor.menu.copyPath", copy: splitEditorPath(file.path).path },
        { icon: "close", label: "local.editor.menu.close", run: () => closeOpenFile(file.id) },
      ],
    },
    {
      title: "local.editor.menu.edit",
      entries: [
        { icon: "undo", label: "local.editor.menu.undo", keys: menuKeysOf("Z"), reason: blocks.write, disabled: state !== null && !canUndo(state), run: inDoc(editorCommands.undo) },
        { icon: "redo", label: "local.editor.menu.redo", keys: isAppleBrowser() ? menuKeysOf("Z", { shift: true }) : menuKeysOf("Y"), reason: blocks.write, disabled: state !== null && !canRedo(state), run: inDoc(editorCommands.redo) },
        { icon: "cut", label: "local.editor.menu.cut", keys: menuKeysOf("X"), reason: blocks.write, run: withClipboard(cutPicked, "local.editor.menu.cutFailed") },
        { icon: "copy", label: "local.editor.menu.copy", keys: menuKeysOf("C"), reason: blocks.view, run: withClipboard(copyPicked, "local.editor.menu.copyFailed") },
        { icon: "paste", label: "local.editor.menu.paste", keys: pasteKeys, reason: blocks.write, run: withClipboard(pasteText, "local.editor.menu.pasteDenied", { keys: pasteKeys.shown }) },
        { icon: "selectAll", label: "local.editor.menu.selectAll", keys: menuKeysOf("A"), reason: blocks.view, run: inDoc(editorCommands.selectAll) },
      ],
    },
    {
      title: "local.editor.menu.search",
      entries: [
        { icon: "search", label: "local.editor.menu.find", keys: menuKeysOf("F"), reason: blocks.view, run: inDoc(editorCommands.find) },
        { icon: "detail", label: "local.editor.menu.findFiles", keys: menuKeysOf("P"), run: onFind },
      ],
    },
  ];
  const all = (close: () => void) => <EntryGroups groups={groups} titled close={close} />;
  if (isPhone) {
    return (
      <Menu label={<span aria-hidden="true">⋯</span>} name={t("local.editor.menu.open")} closeOutside>
        {all}
      </Menu>
    );
  }
  return (
    <div className="nd-editor-bar" role="group" aria-label={t("local.editor.menu.label")} data-part="editor-menu">
      {groups.map((group) => (
        <Menu key={group.title} className="nd-editor-bar-each" label={t(group.title)} closeOutside>
          {(close) => <EntryGroups groups={[group]} titled={false} close={close} />}
        </Menu>
      ))}
      <Menu
        className="nd-editor-bar-all"
        label={
          <>
            <span aria-hidden="true">⋯ </span>
            {t("local.editor.menu.open")}
          </>
        }
        closeOutside
      >
        {all}
      </Menu>
    </div>
  );
}
