// @vitest-environment jsdom
import type { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionFilesOf } from "../src/screens/local/editor-connection.ts";
import { EditorMenu } from "../src/screens/local/editor-menu.tsx";
import { type OpenFile, openFilesOf } from "../src/screens/local/editor-open-files.ts";
import { menuBlocksOf, takesRename } from "../src/screens/local/editor-state.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// ファイルのタブのメニュー（docs/nd-factory/editor-tabs.md の「メニュー」）の、キーの表記と押せない理由。
// 項目を選んだときの動きと、狭い幅で 1 つにまとまることは e2e（editor-menu.spec.ts）が見る

const LINUX = "Mozilla/5.0 (X11; Linux x86_64)";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";

const file: OpenFile = { id: "editor:1", path: "/acme/api/src/a.ts", plan: { issue: null, candidates: [{ path: "/acme/api/src/a.ts", place: "main" }] }, line: null, preview: false, note: null };
const FREE = { save: null, rename: null, write: null, view: null };

/** 1 つにまとめたメニューを開く */
function openMenu(userAgent: string, blocks: ReturnType<typeof menuBlocksOf> = FREE) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
  const open = openFilesOf(sessionFilesOf({ machine_id: "mch_1", session_id: "ses_1" }));
  const { host } = render(<EditorMenu file={file} open={open} blocks={blocks} view={{ current: null as EditorView | null }} isPhone onFind={() => {}} onRename={() => {}} onNotice={() => {}} />);
  click(host.querySelector(".nd-menu-button"));
  return host;
}
const keysOf = (host: HTMLElement) =>
  [...host.querySelectorAll(".nd-menu-item")].map((item) => [item.querySelector(".nd-menu-name")?.textContent, item.querySelector("kbd")?.textContent ?? null, item.getAttribute("aria-keyshortcuts")]);

afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

describe("キーの表記", () => {
  it("設計書の表のとおりのキーを右端に出し、aria-keyshortcuts に同じキーを付ける", () => {
    expect(keysOf(openMenu(LINUX))).toEqual([
      ["保存", "Ctrl S", "Control+S"],
      ["名前の変更", "F2", "F2"],
      ["パスのコピー", null, null],
      ["閉じる", null, null],
      ["元に戻す", "Ctrl Z", "Control+Z"],
      ["やり直す", "Ctrl Y", "Control+Y"],
      ["切り取り", "Ctrl X", "Control+X"],
      ["コピー", "Ctrl C", "Control+C"],
      ["貼り付け", "Ctrl V", "Control+V"],
      ["すべて選択", "Ctrl A", "Control+A"],
      ["ファイルの中の検索と置換", "Ctrl F", "Control+F"],
      ["リポジトリの検索", "Ctrl P", "Control+P"],
    ]);
  });

  it("macOS では ⌘ の表記にし、やり直すは ⌘ ⇧ Z にする", () => {
    const keys = keysOf(openMenu(MAC));
    expect(keys[0]).toEqual(["保存", "⌘ S", "Meta+S"]);
    expect(keys[1]).toEqual(["名前の変更", "F2", "F2"]);
    expect(keys[5]).toEqual(["やり直す", "⌘ ⇧ Z", "Meta+Shift+Z"]);
  });
});

describe("押せない理由", () => {
  const situation = { isRead: true, takes: true, working: false, linked: true, conflicted: false, dirty: true, diffing: false };

  it("保存は、作業中・つながっていない・AI の変更とぶつかっている・変更が無い、の順に見る", () => {
    const save = (part: Partial<typeof situation>) => menuBlocksOf({ ...situation, ...part }).save;
    expect(save({})).toBeNull();
    expect(save({ dirty: false })).toBe("local.editor.menu.clean");
    expect(save({ dirty: false, conflicted: true })).toBe("local.editor.menu.conflict");
    expect(save({ conflicted: true, linked: false })).toBe("local.editor.menu.unlinked");
    expect(save({ linked: false, working: true })).toBe("local.editor.readonly");
  });

  it("名前の変更は、扱えない nd ランタイム・作業中・つながっていない・差分を見ている、の順に見る。AI の変更とぶつかっていても押せる", () => {
    const rename = (part: Partial<typeof situation>) => menuBlocksOf({ ...situation, ...part }).rename;
    expect([rename({}), rename({ dirty: false }), rename({ conflicted: true })]).toEqual([null, null, null]);
    expect(rename({ diffing: true })).toBe("local.editor.menu.diffing");
    expect(rename({ diffing: true, linked: false })).toBe("local.editor.menu.unlinked");
    expect(rename({ linked: false, working: true })).toBe("local.editor.readonly");
    expect(rename({ working: true, takes: false })).toBe("local.editor.rename.outdated");
    expect(rename({ isRead: false })).toBe("local.editor.menu.unread");
  });

  it("名前の変更を扱えないマシンでは、名前の変更だけが押せず、nd ランタイムの更新が要ることを出す", () => {
    const host = openMenu(LINUX, menuBlocksOf({ ...situation, takes: false }));
    expect(buttonNamed(host, "名前の変更")?.getAttribute("aria-disabled")).toBe("true");
    expect([...host.querySelectorAll('[data-part="menu-reason"]')].map((one) => one.textContent)).toEqual(["このPCの nd ランタイムを更新すると使えます"]);
    for (const name of ["保存", "パスのコピー", "閉じる", "切り取り", "貼り付け"]) expect(buttonNamed(host, name)?.getAttribute("aria-disabled")).toBe("false");
  });

  it("マシンの知らせが無いか偽なら扱えない。マシンが分からなければ、つながっていない理由の方を出す", () => {
    expect([{ editor_rename: true }, { editor_rename: false }, {}, null].map((one) => takesRename(one as never))).toEqual([true, false, false, true]);
  });

  it("作業中は書き換える項目だけ、差分を見ている間は本文を読むだけの項目も、読めていないファイルではどちらも押せない", () => {
    const of = (part: Partial<typeof situation>) => {
      const { write, view } = menuBlocksOf({ ...situation, ...part });
      return [write, view];
    };
    expect(of({ linked: false })).toEqual([null, null]);
    expect(of({ working: true })).toEqual(["local.editor.readonly", null]);
    expect(of({ diffing: true })).toEqual(["local.editor.menu.diffing", "local.editor.menu.diffing"]);
    expect(of({ isRead: false })).toEqual(["local.editor.menu.unread", "local.editor.menu.unread"]);
  });

  it("1 つにまとめたメニューでも同じ理由は 1 回だけ出し、ほかの項目は aria-describedby で同じ文を指す", () => {
    const host = openMenu(LINUX, { save: "local.editor.readonly", rename: null, write: "local.editor.readonly", view: null });
    const shown = host.querySelectorAll('[data-part="menu-reason"]');
    expect(shown).toHaveLength(1);
    const noteId = shown[0]!.parentElement!.id;
    for (const name of ["保存", "元に戻す", "切り取り", "貼り付け"]) {
      expect(buttonNamed(host, name)?.getAttribute("aria-disabled")).toBe("true");
      expect(buttonNamed(host, name)?.getAttribute("aria-describedby")).toBe(noteId);
    }
    expect(buttonNamed(host, "すべて選択")?.getAttribute("aria-disabled")).toBe("false");
  });
});

it("サブリポジトリのファイルのパスのコピーは、そのリポジトリの作業場所からの場所を写す", () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as Navigator, { clipboard: { writeText } }));
  const host = document.body;
  openMenu(LINUX);
  click(buttonNamed(host, "パスのコピー"));
  expect(writeText).toHaveBeenCalledWith("src/a.ts");
  vi.unstubAllGlobals();
});
