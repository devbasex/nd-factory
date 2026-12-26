// @vitest-environment jsdom
import { EditorView } from "@codemirror/view";
import type { EditorFileEvent, EditorFileReply, EditorFileRequest } from "@nd-factory/core/editor-files";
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
  let state = { opened: true, linked: true, others: [] };
  let listener: (event: EditorFileEvent) => void = () => {};
  const files = {
    place: { machine_id: "mch_1", session_id },
    getState: () => state,
    subscribe: (one: () => void) => watchers.add(one),
    listen: (one: typeof listener) => (listener = one),
    mark: () => {},
    set onForget(forget: () => void) {
      forgets.push(forget);
    },
    async request(request: EditorFileRequest): Promise<EditorFileReply> {
      requests.push(request);
      if (!state.linked) return { ok: false, error: "failed" };
      const now = "path" in request ? disk.get(request.path) : undefined;
      if (request.op === "read") return now === undefined ? { ok: false, error: "not_found" } : { ok: true, content: now, sha256: await digestOf(now) };
      if (request.op !== "write") return { ok: true } as EditorFileReply;
      const sha256 = now === undefined ? null : await digestOf(now);
      if (sha256 !== request.base) return { ok: false, error: "conflict", sha256 };
      disk.set(request.path, request.content);
      return { ok: true, sha256: await digestOf(request.content) };
    },
  };
  return {
    open: openFilesOf(files as unknown as SessionFiles),
    disk,
    requests,
    set(next: Partial<typeof state>) {
      state = { ...state, ...next };
      for (const one of watchers) one();
    },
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
    await vi.waitFor(() => expect(tabOf(open).state.doc.toString()).toBe("1"));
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
    await vi.waitFor(() => expect(open.list().filter(isRead).map(({ state, conflict }) => [state.doc.toString(), conflict !== null])).toEqual([["AI 1", false], ["2!", true]]));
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
