// @vitest-environment jsdom
import type { EditorFileReply, EditorFileRequest } from "@nd-factory/core/editor-files";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
// 本文の部品は、最初に開いたときに読み込まれる。最初のテストの待ち時間に読み込みの時間が入らないよう、先に読んでおく
import "../src/screens/local/editor-code.ts";
import { forgetSessionFiles, sessionFilesOf } from "../src/screens/local/editor-connection.ts";
import { openFilesOf } from "../src/screens/local/editor-open-files.ts";
import { EditorPanel } from "../src/screens/local/editor-panel.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { SideFiles } from "../src/screens/local/side-files.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// ファイルの名前の変更のダイアログと、その入口（エディターとツリーの F2・ツリーの行の「⋯」）。接続は、作り物の答えを返す偽にする。
// 開いているファイルの扱いは editor-open-files.test.tsx、操作を通した流れは e2e（editor-rename.spec.ts）が見る

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e901";
const PLACE = { machine_id: "mch_1", session_id: SES };
const TALK = { machine_id: "mch_1", container_id: SES, session_id: "claude-1" };
const tick = (work: () => unknown = () => {}) => act(async () => void (await work()));

/** 接続を偽にし、ツリーと、開いたファイル 1 つのエディターを並べて描く */
async function show({ canRename = true, reply = { ok: true } as EditorFileReply } = {}) {
  const requests: EditorFileRequest[] = [];
  const files = sessionFilesOf(PLACE);
  vi.spyOn(files, "request").mockImplementation(async (one) => {
    requests.push(one);
    if (one.op === "rename") return reply;
    if (one.op === "list") return { ok: true, entries: [{ name: "list.test.ts", kind: "file" }, { name: "src", kind: "directory" }] };
    return one.op === "read" ? { ok: true, content: "1", sha256: "x" } : { ok: true };
  });
  const state = { ...files.getState(), opened: true, linked: true };
  vi.spyOn(files, "getState").mockReturnValue(state);
  vi.spyOn(files, "hold").mockReturnValue(() => {});
  const open = openFilesOf(files);
  await tick(() => open.open({ target: { path: "list.test.ts", line: null, issue: null }, preview: false, talk: "/talk" }, { issue: null, candidates: [{ path: "list.test.ts", place: "main" }] }));
  const machine = { machine_id: "mch_1", state: "online", paused: false, editor_rename: canRename } as never;
  const container = { ...PLACE, repository: "acme/web", state: "running" } as never;
  const client = { call: vi.fn(async () => ({ kind: "aborted" })) } as unknown as RouteClient<"R17">;
  const { host } = render(
    <SessionFeedContext value={{ ...NO_FEED, kind: "ready", machines: [machine], containers: [container] } as SessionFeed}>
      <SideFiles client={client} io={{} as ScreenIo} kind="workspace" talk={TALK as never} name="alpha" onChoose={() => {}} onOpenEditor={() => {}} />
      <EditorPanel client={client} machine={machine} container={container} id={open.current()!.id} name="alpha" resume={null} onFind={() => {}} />
    </SessionFeedContext>,
  );
  await vi.waitFor(async () => {
    await tick();
    expect(host.querySelector('[data-file="list.test.ts"]')).not.toBeNull();
  }, { timeout: 10_000 });
  return { host, requests, renames: () => requests.filter(({ op }) => op === "rename") };
}

const press = (element: Element | null, key: string) =>
  act(() => void element!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const row = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-file="list.test.ts"]')!;
const dialog = (host: HTMLElement) => host.querySelector("dialog");
const field = (host: HTMLElement) => dialog(host)!.querySelector("input")!;
const error = (host: HTMLElement) => dialog(host)!.querySelector(".nd-error")?.textContent ?? null;
const confirm = (host: HTMLElement) => buttonNamed(dialog(host)!, "変更する")!;

afterEach(() => {
  unmountAll();
  forgetSessionFiles();
  vi.restoreAllMocks();
});

describe("入口", () => {
  it("エディターとツリーの F2・ツリーの行の「⋯」のどれも、今の名前の、拡張子の前までを選んだ同じダイアログを開く", async () => {
    const { host, renames } = await show();
    const openings = [
      () => press(host.querySelector('[data-part="editor"]'), "F2"),
      () => press(row(host), "F2"),
      () => {
        click(row(host).querySelector(".nd-menu-button"));
        click(buttonNamed(row(host), "名前の変更"));
      },
    ];
    for (const opening of openings) {
      opening();
      const input = field(host);
      expect([dialog(host)!.querySelector("h2")!.textContent, input.value, input.value.slice(input.selectionStart!, input.selectionEnd!)]).toEqual(["名前の変更", "list.test.ts", "list.test"]);
      click(buttonNamed(dialog(host)!, "キャンセル"));
      expect(dialog(host)).toBeNull();
    }
    // フォルダーの名前は変えられない
    const folder = host.querySelector('[data-file="src"]')!;
    press(folder, "F2");
    expect([dialog(host), folder.querySelector(".nd-menu"), renames()]).toEqual([null, null, []]);
  });

  it("editor_rename が偽のマシンでは、どの入口からも要求を送らない。行の「⋯」に更新が要ることを出し、パスのコピーと保存は使える", async () => {
    const { host, renames, requests } = await show({ canRename: false });
    press(host.querySelector('[data-part="editor"]'), "F2");
    press(row(host), "F2");
    click(row(host).querySelector(".nd-menu-button"));
    const item = buttonNamed(row(host), "名前の変更")!;
    expect([item.getAttribute("aria-disabled"), row(host).querySelector('[data-part="menu-reason"]')!.textContent]).toEqual(["true", "このPCの nd ランタイムを更新すると使えます"]);
    click(item);
    expect([dialog(host), renames()]).toEqual([null, []]);
    expect(buttonNamed(row(host), "パスのコピー")!.getAttribute("aria-disabled")).toBe("false");
    expect(requests.map(({ op }) => op)).toEqual(expect.arrayContaining(["list", "read", "watch"]));
  });

  it("行の「⋯」の中で押したキーは、行を開かず、ツリーの行も動かさない", async () => {
    const { host, requests } = await show();
    const before = requests.length;
    click(row(host));
    click(row(host).querySelector(".nd-menu-button"));
    const item = buttonNamed(row(host), "名前の変更")!;
    act(() => item.focus());
    press(item, "ArrowUp");
    press(item, "Enter");
    expect(row(host).getAttribute("data-chosen")).toBe("true");
    expect(requests.length).toBe(before);
  });
});

describe("ダイアログ", () => {
  it("使えない名前は、要求を送らずに、欄の下に理由を出す。直すと消える", async () => {
    const { host, renames } = await show();
    press(row(host), "F2");
    for (const name of ["a/b", "a\u0007", "-a", ".", "..", ".git", "a".repeat(256)]) {
      typeInto(field(host), name);
      expect([error(host)?.startsWith("この名前は使えません"), confirm(host).disabled], name).toEqual([true, true]);
      await tick(() => void field(host).form!.requestSubmit());
    }
    typeInto(field(host), "ok.ts");
    expect([error(host), confirm(host).disabled, renames()]).toEqual([null, false, []]);
  });

  it("変えたら閉じ、断られたら閉じずに欄の下に理由を出す", async () => {
    const done = await show();
    press(row(done.host), "F2");
    typeInto(field(done.host), "new.ts");
    await tick(() => click(confirm(done.host)));
    expect([dialog(done.host), done.renames()]).toEqual([null, [{ op: "rename", path: "list.test.ts", name: "new.ts" }]]);
    expect(done.host.querySelector(".nd-editor-path")!.textContent).toBe("new.ts");
    unmountAll();
    forgetSessionFiles();

    for (const [code, message] of [["exists", "同じ名前のファイルかフォルダーがあります"], ["invalid", "セッションを再起動してください"], ["not_found", "名前を変更できませんでした"]] as const) {
      const { host } = await show({ reply: { ok: false, error: code } });
      press(row(host), "F2");
      typeInto(field(host), "new.ts");
      await tick(() => click(confirm(host)));
      expect(error(host)).toContain(message);
      expect(host.querySelector(".nd-editor-path")!.textContent).toBe("list.test.ts");
      unmountAll();
      forgetSessionFiles();
    }
  });
});
