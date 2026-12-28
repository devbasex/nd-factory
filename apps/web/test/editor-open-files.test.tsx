// @vitest-environment jsdom
import { undoDepth } from "@codemirror/commands";
import { language } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { type EditorFileEvent, type EditorFileReply, type EditorFileRequest, renamedEditorPath } from "@nd-factory/core/editor-files";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetSessionFiles, type SessionFiles, sessionFilesOf } from "../src/screens/local/editor-connection.ts";
import { closeOpenFile, type FileTab, isRead, lastSeenFile, openFileAt, type OpenFiles, openFilesOf, raiseLastSeen, stopAsking, useOpenFiles } from "../src/screens/local/editor-open-files.ts";
import { useForgetGoneFiles } from "../src/screens/local/session-feed.ts";
import { digestOf } from "../src/screens/shared/digest.ts";
import { render, unmountAll } from "./support/render.tsx";

// 開いているファイルの置き場（src/screens/local/editor-open-files.ts）。接続は、作り物の作業場所で答える偽にする。本文を打つ流れと描き方は e2e（editor-panel.spec.ts）が見る

/** 偽の接続の置き場を片付ける。サインアウトと同じく、中身を聞かずに消す */
const forgets: (() => void)[] = [];
function newFiles(contents: Record<string, string>, session_id = "ses_1") {
  const disk = new Map(Object.entries(contents));
  const requests: EditorFileRequest[] = [];
  const watchers = new Set<() => void>();
  let state = { opened: true, linked: true, others: [], changed: new Set<string>() };
  // 次の要求を、答える前に止めるか（hold）、行ってから答えを返さずに接続を切る（drop）
  let held: { readonly op: string; readonly wait: Promise<void> } | null = null;
  let dropped: string | null = null;
  let listener: (event: EditorFileEvent) => void = () => {};
  const files = {
    place: { machine_id: "mch_1", session_id },
    getState: () => state,
    subscribe: (one: () => void) => {
      watchers.add(one);
      return () => void watchers.delete(one);
    },
    listen: (one: typeof listener) => (listener = one),
    mark: (_path: string, _changed: boolean) => {},
    set onForget(forget: () => void) {
      forgets.push(forget);
    },
    async request(request: EditorFileRequest): Promise<EditorFileReply> {
      requests.push(request);
      if (held?.op === request.op) await held.wait;
      const reply = await answer(request);
      if (dropped !== request.op) return reply;
      dropped = null;
      set({ linked: false });
      return { ok: false, error: "failed" };
    },
  };
  const set = (next: Partial<typeof state>) => {
    state = { ...state, ...next };
    for (const one of [...watchers]) one();
  };
  async function answer(request: EditorFileRequest): Promise<EditorFileReply> {
    if (!state.linked) return { ok: false, error: "failed" };
    const now = "path" in request ? disk.get(request.path) : undefined;
    if (request.op === "read") return now === undefined ? { ok: false, error: "not_found" } : { ok: true, content: now, sha256: await digestOf(now) };
    if (request.op === "rename") {
      const to = renamedEditorPath(request.path, request.name)!;
      if (now === undefined || disk.has(to)) return { ok: false, error: now === undefined ? "not_found" : "exists" };
      disk.delete(request.path);
      disk.set(to, now);
      return { ok: true };
    }
    if (request.op !== "write") return { ok: true } as EditorFileReply;
    const sha256 = now === undefined ? null : await digestOf(now);
    if (sha256 !== request.base) return { ok: false, error: "conflict", sha256 };
    disk.set(request.path, request.content);
    return { ok: true, sha256: await digestOf(request.content) };
  }
  return {
    files,
    open: openFilesOf(files as unknown as SessionFiles),
    disk,
    requests,
    set,
    /** 次からの op の要求を、返す関数を呼ぶまで答えずに待たせる */
    hold(op: string) {
      let release = () => {};
      held = { op, wait: new Promise<void>((resolve) => (release = resolve)) };
      return () => {
        held = null;
        release();
      };
    },
    /** 次の op の要求を行い、答えを返さずに接続を切る */
    drop: (op: string) => void (dropped = op),
    /** そのファイルが消えた知らせを送る */
    vanish: (path: string) => listener({ event: "changed", path, sha256: null }),
    async change(path: string, content: string) {
      disk.set(path, content);
      listener({ event: "changed", path, sha256: await digestOf(content) });
    },
  };
}

const openFile = (open: OpenFiles, path: string, preview = false) => open.open({ target: { path, line: null, issue: null }, preview, talk: "/m/mch_1/c/ses_1/sessions/claude-1" }, { issue: null, candidates: [{ path, place: "main" }] });
/** 今見ている、中身を読めたファイル */
function tabOf(open: OpenFiles): FileTab {
  const file = open.current();
  if (file === null || !isRead(file)) throw new Error("ファイルを読めていない");
  return file;
}
/** 本文の末尾に打つ */
function type(tab: FileTab, insert: string): void {
  const view = new EditorView({ state: tab.state });
  view.dispatch({ changes: { from: view.state.doc.length, insert } });
  view.destroy();
}
const paths = (open: OpenFiles) => open.list().map(({ path }) => path);
const lastWatch = (requests: readonly EditorFileRequest[]) => requests.filter((one) => one.op === "watch").at(-1)?.paths;
/** ブラウザーのタブを閉じようとしたときに、標準の確認が出るか */
const warns = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

afterEach(() => {
  for (const forget of forgets.splice(0)) forget();
  forgetSessionFiles();
  unmountAll();
});

describe("ファイルのタブ", () => {
  it("プレビューのタブは次のプレビューと入れ替わり、打ったタブは残る", async () => {
    const { open } = newFiles({ a: "1", b: "2", c: "3" });
    await openFile(open, "a", true);
    await openFile(open, "b", true);
    expect(paths(open)).toEqual(["b"]);
    type(tabOf(open), "!");
    await openFile(open, "c", true);
    expect(paths(open)).toEqual(["b", "c"]);
    expect(open.current()?.path).toBe("c");
    open.close("b");
  });

  it("今のファイルを閉じると右の隣へ、右が無ければ左の隣へ移る", async () => {
    const { open } = newFiles({ a: "1", b: "2", c: "3" });
    for (const path of ["a", "b", "c"]) await openFile(open, path);
    open.show("b");
    open.close("b");
    expect(open.current()?.path).toBe("c");
    open.close("c");
    expect(open.current()?.path).toBe("a");
    open.close("a");
    expect(open.current()).toBeNull();
  });
});

describe("すべてのセッションの一覧", () => {
  /** 今の一覧を読む。変わるたびに描き直すので、読み終えた後の値になる */
  function watchList() {
    let now: ReturnType<typeof useOpenFiles>;
    function Rows() {
      now = useOpenFiles();
      return null;
    }
    render(<Rows />);
    return () => now;
  }
  const tick = (work: () => unknown) => act(async () => void (await work()));

  it("プレビューのタブは、セッションが違っても 1 つだけで、次のファイルは同じタブの id を引き継ぐ", async () => {
    const list = watchList();
    const [one, two] = [newFiles({ a: "1" }, "ses_1"), newFiles({ b: "2" }, "ses_2")];
    await tick(() => openFile(one.open, "a", true));
    const [before] = list().rows;
    await tick(() => openFile(two.open, "b", true));
    expect(list().rows.map(({ id, session_id, path, preview }) => [id, session_id, path, preview])).toEqual([[before!.id, "ses_2", "b", true]]);
    // id にはファイルの名前も場所も入れない
    expect(before!.id).toMatch(/^editor:\d+$/);
  });

  it("開いているファイルをもう一度開くと、2 つ目を出さずにそのタブを前に出す", async () => {
    const list = watchList();
    const { open } = newFiles({ a: "1", b: "2" });
    await tick(() => openFile(open, "a"));
    await tick(() => openFile(open, "b"));
    const { raised } = list();
    await tick(() => openFile(open, "a", true));
    expect([paths(open), open.current()?.path]).toEqual([["a", "b"], "a"]);
    expect(list().raised).toEqual({ id: open.current()!.id, count: raised!.count + 1 });
  });

  it("エディターの入口は、そのセッションで最後に見たファイルを前に出し、無ければ偽を返す", async () => {
    const list = watchList();
    const { open } = newFiles({ a: "1", b: "2" });
    await tick(() => openFile(open, "a"));
    await tick(() => openFile(open, "b"));
    await tick(() => open.show("a"));
    expect(lastSeenFile(list().rows, "ses_1")?.path).toBe("a");
    await tick(() => expect([raiseLastSeen("ses_1"), raiseLastSeen("ses_9")]).toEqual([true, false]));
    expect(list().raised?.id).toBe(open.current()!.id);
  });

  it("変更のあるファイルは閉じる前に聞き、やめるとタブと書きかけが残る。変更が無ければ聞かずに閉じる", async () => {
    const list = watchList();
    const { open } = newFiles({ a: "1", b: "2" });
    await tick(() => openFile(open, "a"));
    await tick(() => openFile(open, "b"));
    const id = open.current()!.id;
    await tick(() => type(tabOf(open), "!"));
    expect(list().rows.map(({ path, dirty }) => [path, dirty])).toEqual([["a", false], ["b", true]]);
    await tick(() => closeOpenFile(id));
    expect([list().asking, paths(open)]).toEqual([id, ["a", "b"]]);
    await tick(stopAsking);
    expect([list().asking, tabOf(open).dirty]).toEqual([null, true]);
    await tick(() => closeOpenFile(open.list()[0]!.id));
    expect([list().asking, paths(open)]).toEqual([null, ["b"]]);
  });

  it("読めないファイルは、読めなかった理由を持つタブにする", async () => {
    const { open } = newFiles({});
    await openFile(open, "gone");
    const file = open.current()!;
    expect([isRead(file), file.note, openFileAt(file.id)?.file === file]).toEqual([false, "local.editor.openFailed", true]);
  });

  it("つながる前に開いたファイルは、つながったときに読む", async () => {
    const { open, set, requests } = newFiles({ a: "1" });
    set({ opened: false, linked: false });
    await openFile(open, "a");
    expect([isRead(open.current()!), requests.filter(({ op }) => op === "read").length]).toEqual([false, 0]);
    set({ opened: true });
    set({ linked: true });
    await vi.waitFor(() => expect(tabOf(open).state.doc.toString()).toBe("1"), { interval: 1 });
  });
});

describe("保存して閉じる", () => {
  it("書けたら閉じる", async () => {
    const { open, disk } = newFiles({ a: "1" });
    await openFile(open, "a");
    type(tabOf(open), "!");
    await open.saveAndClose("a");
    expect([paths(open), disk.get("a")]).toEqual([[], "1!"]);
  });

  it("書けなければ閉じず、書きかけと知らせを残す", async () => {
    const { open, set, disk } = newFiles({ a: "1" });
    await openFile(open, "a");
    type(tabOf(open), "!");
    set({ linked: false });
    await open.saveAndClose("a");
    expect([paths(open), tabOf(open).dirty, tabOf(open).note, disk.get("a")]).toEqual([["a"], true, "local.editor.saveFailed", "1"]);
    open.close("a");
  });

  it("保存の間に AI の変更とぶつかったら閉じず、AI の変更も上書きしない", async () => {
    const { open, disk } = newFiles({ a: "1" });
    await openFile(open, "a");
    type(tabOf(open), "!");
    disk.set("a", "AI");
    await open.saveAndClose("a");
    expect([paths(open), tabOf(open).conflict !== null, disk.get("a")]).toEqual([["a"], true, "AI"]);
    open.close("a");
  });

  it("会話が作業中なら書かず、閉じない", async () => {
    const { open, requests } = newFiles({ a: "1" });
    await openFile(open, "a");
    type(tabOf(open), "!");
    open.setWorking(true);
    await open.saveAndClose("a");
    expect([paths(open), requests.some(({ op }) => op === "write")]).toEqual([["a"], false]);
    open.close("a");
  });
});

describe("見張り", () => {
  it("つなぎ直したら 1 回にまとめて、最後に見た 64 個までを見張らせる", async () => {
    const names = Array.from({ length: 66 }, (_, i) => `f${i}`);
    const { open, requests, set } = newFiles(Object.fromEntries(names.map((name) => [name, name])));
    for (const name of names) await openFile(open, name);
    open.show("f2");
    set({ linked: false });
    const before = requests.length;
    set({ linked: true });
    expect(requests.length - before).toBe(1);
    expect(lastWatch(requests)).toEqual([...names.slice(3), "f2"]);
  });

  it("見張っていなかった間に AI が変えたファイルは、つながったときに読み直し、書きかけがあれば黙って上書きせずに知らせる", async () => {
    const { open, disk, set } = newFiles({ a: "1", b: "2" });
    await openFile(open, "a");
    await openFile(open, "b");
    type(tabOf(open), "!");
    set({ opened: false, linked: false });
    disk.set("a", "AI 1");
    disk.set("b", "AI 2");
    set({ opened: true });
    set({ linked: true });
    await vi.waitFor(() => expect(open.list().filter(isRead).map(({ state, conflict }) => [state.doc.toString(), conflict !== null])).toEqual([["AI 1", false], ["2!", true]]), { interval: 1 });
    open.close("b");
  });

  it("差分の右で直した中身は、描く部品を作り直しても残り、AI の変更を黙って上書きしない", async () => {
    const { open, disk, change } = newFiles({ a: "1" });
    await openFile(open, "a");
    const tab = tabOf(open);
    type(tab, "!");
    await change("a", "AI");
    await open.showDiff(tab);
    tab.diff!.mine = tab.diff!.mine.append(tab.diff!.mine);
    await open.saveMine(tab, tab.diff!);
    expect([disk.get("a"), tab.dirty, tab.conflict]).toEqual(["1!1!", false, null]);
  });
});

describe("名前の変更", () => {
  const sent = (requests: readonly EditorFileRequest[]) => requests.filter(({ op }) => op === "rename" || op === "write").map((one) => ("path" in one ? `${one.op} ${one.path}` : one.op));
  /** 開いて末尾に打ち、カーソルを先頭へ動かしたファイル */
  async function drafted(contents: Record<string, string>, path: string) {
    const made = newFiles(contents);
    await openFile(made.open, path, true);
    const view = new EditorView({ state: tabOf(made.open).state });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
    view.dispatch({ selection: { anchor: 1 } });
    view.destroy();
    return made;
  }

  it("タブの名前が替わり、本文・書きかけ・元に戻す履歴・カーソルが残り、新しい名前へ保存する。並びとタブの id は変わらない", async () => {
    const { open, disk } = await drafted({ "src/a.ts": "one", b: "2" }, "src/a.ts");
    await openFile(open, "b");
    open.show("src/a.ts");
    const { id } = tabOf(open);
    expect(await open.rename("src/a.ts", "z.md")).toBeNull();
    const tab = tabOf(open);
    expect([paths(open), tab.id, tab.dirty, tab.preview, tab.state.doc.toString(), tab.state.selection.main.head, undoDepth(tab.state)]).toEqual([["src/z.md", "b"], id, true, false, "one!", 1, 1]);
    // 名前の変更は保存をしない
    expect(disk.get("src/z.md")).toBe("one");
    // 変えた後に打った文字も、同じタブに届く
    type(tab, "?");
    await open.save("src/z.md");
    expect([disk.get("src/z.md"), disk.has("src/a.ts"), tab.dirty]).toEqual(["one!?", false, false]);
  });

  it("拡張子を変えると、色分けが新しい名前の言語に替わり、言語の無い名前では色分けを外す", async () => {
    const { open } = newFiles({ "a.json": "{}" });
    await openFile(open, "a.json");
    const nameOf = () => EditorState.create({ extensions: tabOf(open).language }).facet(language)?.name;
    await vi.waitFor(() => expect(nameOf()).toBe("json"), { interval: 1 });
    await open.rename("a.json", "a.css");
    await vi.waitFor(() => expect(nameOf()).toBe("css"), { interval: 1 });
    await open.rename("a.css", "plain");
    await vi.waitFor(() => expect(nameOf()).toBeUndefined(), { interval: 1 });
  });

  it("新しい名前を見張り、元の名前のファイルが消えた知らせが来ても、AI の変更と取り違えない", async () => {
    const { open, requests, hold, vanish } = newFiles({ a: "1", b: "2" });
    await openFile(open, "a");
    await openFile(open, "b");
    const release = hold("rename");
    const renamed = open.rename("a", "c");
    await vi.waitFor(() => expect(sent(requests)).toEqual(["rename a"]), { interval: 1 });
    // 答えを待つ間と、変えた後
    vanish("a");
    release();
    await renamed;
    vanish("a");
    expect(lastWatch(requests)).toEqual(["c", "b"]);
    expect(open.list().filter(isRead).map(({ path, conflict }) => [path, conflict])).toEqual([["c", null], ["b", null]]);
  });

  it("名前を変えている間に AI が変えた中身を、変えた後に読み直す", async () => {
    const { open, disk, requests, hold } = newFiles({ a: "1" });
    await openFile(open, "a");
    const release = hold("rename");
    const renamed = open.rename("a", "b");
    await vi.waitFor(() => expect(sent(requests)).toEqual(["rename a"]), { interval: 1 });
    disk.set("a", "AI");
    release();
    await renamed;
    await vi.waitFor(() => expect(tabOf(open).state.doc.toString()).toBe("AI"), { interval: 1 });
  });

  it("保存の答えを待つ間は名前の変更を送らず、名前の変更の答えを待つ間は保存を送らない。保存は新しい名前へ書く", async () => {
    const { open, disk, requests, hold } = await drafted({ a: "1" }, "a");
    const saved = hold("write");
    const saving = open.save("a");
    await vi.waitFor(() => expect(sent(requests)).toEqual(["write a"]), { interval: 1 });
    const renaming = open.rename("a", "b");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent(requests)).toEqual(["write a"]);
    saved();
    await Promise.all([saving, renaming]);

    type(tabOf(open), "?");
    const release = hold("rename");
    const second = open.rename("b", "c");
    await vi.waitFor(() => expect(sent(requests)).toEqual(["write a", "rename a", "rename b"]), { interval: 1 });
    const later = open.save("b");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent(requests)).toEqual(["write a", "rename a", "rename b"]);
    release();
    await Promise.all([second, later]);
    expect(sent(requests).at(-1)).toBe("write c");
    expect([...disk]).toEqual([["c", "1!?"]]);
  });

  it("使えない名前と、タブで開いている名前は、要求を送らずに断る。同じ名前があれば、その理由を返してタブを変えない", async () => {
    const { open, requests } = newFiles({ a: "1", b: "2", c: "3" });
    await openFile(open, "a");
    await openFile(open, "b");
    for (const name of ["", "x/y", "x\\y", "x\u0007", "-x", ".", "..", ".git", "あ".repeat(86)]) expect(await open.rename("a", name), name).toBe("local.editor.rename.invalid");
    expect(await open.rename("a", "b")).toBe("local.editor.rename.opened");
    expect(sent(requests)).toEqual([]);
    expect(await open.rename("a", "c")).toBe("local.editor.rename.exists");
    expect(paths(open)).toEqual(["a", "b"]);
  });

  it("nd ランタイムが invalid を返したら、コンテナが古いことを返す", async () => {
    const { open, files } = newFiles({ a: "1" });
    vi.spyOn(files, "request").mockResolvedValue({ ok: false, error: "invalid" });
    expect(await open.rename("a", "b")).toBe("local.editor.rename.oldContainer");
  });

  it("答えが届く前に切れても、つなぎ直した後に、変わっていればタブの名前を替え、元の名前の消えた知らせを出さない", async () => {
    const { open, set, drop, requests } = await drafted({ a: "1" }, "a");
    drop("rename");
    const renaming = open.rename("a", "b");
    await vi.waitFor(() => expect(sent(requests)).toEqual(["rename a"]), { interval: 1 });
    // つながるまでは、どちらとも決めない
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(paths(open)).toEqual(["a"]);
    set({ opened: false });
    set({ opened: true, linked: true });
    expect(await renaming).toBeNull();
    expect([paths(open), tabOf(open).dirty, tabOf(open).conflict, lastWatch(requests)]).toEqual([["b"], true, null, ["b"]]);
  });

  it("切れる前に変わっていなければ、タブの名前を変えずに、変えられなかったことを返す。新しい名前の中身が違うときも同じ", async () => {
    for (const after of [{ a: "1" }, { b: "ほかの中身" }]) {
      const { open, set, drop, disk, requests } = newFiles({ a: "1" }, `ses_${Object.keys(after)[0]}`);
      await openFile(open, "a");
      drop("rename");
      const renaming = open.rename("a", "b");
      await vi.waitFor(() => expect(sent(requests)).toEqual(["rename a"]), { interval: 1 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      disk.clear();
      for (const [path, content] of Object.entries(after)) disk.set(path, content);
      set({ linked: true });
      expect(await renaming).toBe("local.editor.rename.failed");
      expect(paths(open)).toEqual(["a"]);
    }
  });

  it("開いていないファイルも変えられ、変えた後に元の path と新しい path を知らせる。読めなかったタブは、新しい名前で読み直す", async () => {
    const { open, disk } = newFiles({ "/acme/api/a": "1" });
    const heard: string[][] = [];
    open.onRenamed((...one) => heard.push(one));
    expect(await open.rename("/acme/api/a", "b")).toBeNull();
    expect([heard, paths(open)]).toEqual([[["/acme/api/a", "/acme/api/b"]], []]);
    await openFile(open, "c");
    expect(isRead(open.current()!)).toBe(false);
    disk.set("c", "3");
    await open.rename("c", "d");
    await vi.waitFor(() => expect([tabOf(open).path, tabOf(open).state.doc.toString()]).toEqual(["d", "3"]), { interval: 1 });
  });
});

// 現状固定（#2933）。置き場の作りを分ける前の振る舞いを、置き場の公開の操作から固定する
describe("探す場所が 2 つ以上あるファイル", () => {
  /** 実行の作業場所、メインの作業場所の順に探す */
  const openRun = (open: OpenFiles, preview: boolean, line: number | null = null) =>
    open.open({ target: { path: "a", line, issue: 7 }, preview, talk: "/t" }, { issue: 7, candidates: [{ path: ".worktrees/run/7/a", place: "worktree" }, { path: "a", place: "main" }] });

  it("前の場所に無ければ次の場所のファイルを同じタブに開き、開いた場所を知らせる", async () => {
    const { open } = newFiles({ a: "1", b: "2" });
    await openFile(open, "b");
    await openRun(open, false, 1);
    const tab = tabOf(open);
    expect([paths(open), tab.path, tab.line, tab.note]).toEqual([["b", "a"], "a", 1, "local.editor.mainPlace"]);
  });

  it("次の場所のファイルが開いていれば、読むのを待つタブを外してそのタブへ移る。待つ間にほかのファイルを見たら移らない", async () => {
    for (const looksAway of [false, true]) {
      const { open, hold } = newFiles({ a: "1", b: "2" }, `ses_${looksAway}`);
      await openFile(open, "a", true);
      const { id } = tabOf(open);
      await openFile(open, "b");
      const release = hold("read");
      const opening = openRun(open, false, 1);
      expect(paths(open)).toEqual(["a", "b", ".worktrees/run/7/a"]);
      if (looksAway) open.show("b");
      release();
      await opening;
      expect([paths(open), open.current()?.path]).toEqual([["a", "b"], looksAway ? "b" : "a"]);
      const joined = open.list()[0] as FileTab;
      expect([joined.id, joined.preview, joined.note, joined.line]).toEqual([id, false, "local.editor.mainPlace", looksAway ? null : 1]);
    }
  });

  it("中身を読む間に閉じたら、読み終えてもタブを出さない", async () => {
    const { open, hold } = newFiles({ a: "1" });
    const release = hold("read");
    const opening = openFile(open, "a");
    open.close("a");
    release();
    await opening;
    expect([paths(open), open.current()]).toEqual([[], null]);
  });
});

describe("AI の変更とのぶつかり", () => {
  /** 書きかけのある間に、AI が中身を変えたファイル */
  async function conflicted() {
    const made = newFiles({ a: "1" });
    await openFile(made.open, "a");
    const tab = tabOf(made.open);
    type(tab, "!");
    await made.change("a", "AI");
    return { ...made, tab };
  }

  it("AI の中身を読むと書きかけを捨て、読めなければ書きかけを残して知らせる", async () => {
    const { open, tab, set } = await conflicted();
    set({ linked: false });
    await open.takeTheirs(tab);
    await open.showDiff(tab);
    expect([tab.state.doc.toString(), tab.dirty, tab.diff, tab.note]).toEqual(["1!", true, null, "local.editor.saveFailed"]);
    set({ linked: true });
    await open.takeTheirs(tab);
    expect([tab.state.doc.toString(), tab.dirty, tab.conflict]).toEqual(["AI", false, null]);
  });

  it("ぶつかっている間は保存を送らず、上書きを選ぶと自分の中身を書く", async () => {
    const { open, tab, disk } = await conflicted();
    await open.save("a");
    expect(disk.get("a")).toBe("AI");
    await open.overwrite(tab);
    expect([disk.get("a"), tab.dirty, tab.conflict]).toEqual(["1!", false, null]);
  });

  it("ファイルが消えたら、書きかけが無くても中身を残して知らせる", async () => {
    const { open, disk, set, vanish } = newFiles({ a: "1", b: "2" });
    await openFile(open, "a");
    await openFile(open, "b");
    vanish("b");
    // 見張っていなかった間に消えたとき
    set({ opened: false, linked: false });
    disk.delete("a");
    set({ opened: true, linked: true });
    await vi.waitFor(() => expect(open.list().filter(isRead).map(({ state, conflict }) => [state.doc.toString(), conflict])).toEqual([["1", { sha: null }], ["2", { sha: null }]]), { interval: 1 });
  });

  it("書けたのに答えが届かなかった保存は、AI の変更と取り違えずに、次の保存で重ねて書く", async () => {
    const { open, disk, set, drop } = newFiles({ a: "1" });
    await openFile(open, "a");
    const tab = tabOf(open);
    type(tab, "!");
    drop("write");
    await open.save("a");
    expect([disk.get("a"), tab.dirty, tab.note]).toEqual(["1!", true, "local.editor.saveFailed"]);
    type(tab, "?");
    set({ linked: true });
    await open.save("a");
    expect([disk.get("a"), tab.dirty, tab.conflict, tab.note]).toEqual(["1!?", false, null, null]);
  });

  it("AI の変えた印は、読み直しても人が開き直すまで残し、名前を変えると新しい名前へ移す", async () => {
    const { open, files, change } = newFiles({ a: "1", b: "2" });
    const mark = vi.spyOn(files, "mark");
    await openFile(open, "a");
    await openFile(open, "b");
    mark.mockClear();
    await change("a", "AI");
    await vi.waitFor(() => expect((open.list()[0] as FileTab).state.doc.toString()).toBe("AI"), { interval: 1 });
    expect(mark.mock.calls).toEqual([["a", true]]);
    files.getState().changed.add("a");
    await open.rename("a", "c");
    expect(mark.mock.calls.slice(1)).toEqual([["a", false], ["c", true]]);
    open.show("c");
    expect(mark.mock.calls.at(-1)).toEqual(["c", false]);
  });
});

it("固定したプレビューのタブは、次のプレビューと入れ替わらない", async () => {
  const { open } = newFiles({ a: "1", b: "2" });
  await openFile(open, "a", true);
  open.pin(tabOf(open));
  await openFile(open, "b", true);
  expect(paths(open)).toEqual(["a", "b"]);
});

describe("書きかけを守る・消す", () => {
  it("保存していない変更がある間だけ、ブラウザーの標準の確認を出す", async () => {
    const { open } = newFiles({ a: "1" });
    await openFile(open, "a");
    expect(warns()).toBe(false);
    type(tabOf(open), "!");
    expect(warns()).toBe(true);
    await open.save("a");
    expect(warns()).toBe(false);
  });

  /** そのセッションの置き場に、書きかけのファイルを 1 つ置く */
  async function draftIn(session_id: string) {
    const files = sessionFilesOf({ machine_id: "mch_1", session_id });
    vi.spyOn(files, "request").mockImplementation(async (one) => (one.op === "read" ? { ok: true, content: "1", sha256: "x" } : { ok: false, error: "failed" }));
    // つながっている
    vi.spyOn(files, "getState").mockReturnValue({ ...files.getState(), opened: true, linked: true });
    await openFile(openFilesOf(files), "a");
    type(tabOf(openFilesOf(files)), "!");
    return () => paths(openFilesOf(sessionFilesOf({ machine_id: "mch_1", session_id })));
  }

  it("サインアウトでは、どのセッションの中身も聞かずに消し、標準の確認も出さない", async () => {
    const left = [await draftIn("ses_1"), await draftIn("ses_2")];
    forgetSessionFiles();
    expect(left.map((of) => of())).toEqual([[], []]);
    expect(warns()).toBe(false);
  });

  const TEAMS = [{ team_id: "team_a", name: "a" }, { team_id: "team_b", name: "b" }] as never[];
  const PROJECTS = [{ project_id: "prj_a", team_id: "team_a" }, { project_id: "prj_b", team_id: "team_b" }] as never[];
  const row = (session_id: string, project_id: string, state = "running") => ({ machine_id: "mch_1", session_id, project_id, state }) as never;
  function Watch({ of: [containers, teams, projects] }: { of: Parameters<typeof useForgetGoneFiles> }) {
    useForgetGoneFiles(containers, teams, projects);
    return null;
  }

  it("セッションを削除したか席を失ったら、そのセッションの中身だけを消す。停止しただけのときと、読めていない間は残す", async () => {
    const [one, two, three] = [await draftIn("ses_1"), await draftIn("ses_2"), await draftIn("ses_3")];
    const left = () => [one(), two(), three()].map((all) => all.length);
    const rows = [row("ses_1", "prj_a"), row("ses_2", "prj_b"), row("ses_3", "prj_a")];
    const view = render(<Watch of={[rows, TEAMS, PROJECTS]} />);
    // 停止しただけ・一覧を読めていない・チームとプロジェクトを読めていない
    view.rerender(<Watch of={[[row("ses_1", "prj_a", "stopped"), ...rows.slice(1)], TEAMS, PROJECTS]} />);
    view.rerender(<Watch of={[null, TEAMS, PROJECTS]} />);
    view.rerender(<Watch of={[rows, null, null]} />);
    expect(left()).toEqual([1, 1, 1]);
    // ses_1 を削除した
    view.rerender(<Watch of={[rows.slice(1), TEAMS, PROJECTS]} />);
    expect(left()).toEqual([0, 1, 1]);
    // team_b の席を失った。プロジェクトもチームも見えなくなり、セッションの行は残る
    view.rerender(<Watch of={[rows.slice(1), TEAMS.slice(0, 1), PROJECTS.slice(0, 1)]} />);
    expect(left()).toEqual([0, 0, 1]);
  });
});
