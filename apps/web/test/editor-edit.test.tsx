// @vitest-environment jsdom
import { EditorView } from "@codemirror/view";
import type { EditorFileReply, EditorFileRequest } from "@nd-factory/core/editor-files";
import { act } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
// 本文の部品は、最初に開いたときに読み込まれる。最初のテストの待ち時間に読み込みの時間が入らないよう、先に読んでおく
import "../src/screens/local/editor-code.ts";
import { forgetSessionFiles, sessionFilesOf } from "../src/screens/local/editor-connection.ts";
import { OpenFilesKeeper } from "../src/screens/local/editor-files.tsx";
import { type FileTab, isRead, openFilesOf } from "../src/screens/local/editor-open-files.ts";
import { EditorPanel } from "../src/screens/local/editor-panel.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { digestOf } from "../src/screens/shared/digest.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// ファイルのタブを開いて直すときの、下の帯の「保存」・メニューの切り取りとコピー・AI の変更の知らせと差分・閉じるときの確認（docs/nd-factory/editor-tabs.md）。
// 接続は、作り物の中身を持つ偽にする。打つ・はみ出さない・フォーカスが移ることは e2e（editor-panel.spec.ts・editor-menu.spec.ts）が見る

const PLACE = { machine_id: "mch_1", session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e911" };
const TEXT = "one\ntwo\n";
const tick = (work: () => unknown = () => {}) => act(async () => void (await work()));

async function show() {
  let disk = TEXT;
  let canWrite = true;
  const writes: Extract<EditorFileRequest, { op: "write" }>[] = [];
  const files = sessionFilesOf(PLACE);
  vi.spyOn(files, "request").mockImplementation(async (one): Promise<EditorFileReply> => {
    if (one.op === "read") return { ok: true, content: disk, sha256: await digestOf(disk) };
    if (one.op !== "write") return { ok: true };
    writes.push(one);
    const sha256 = await digestOf(disk);
    if (!canWrite) return { ok: false, error: "failed" } as unknown as EditorFileReply;
    if (sha256 !== one.base) return { ok: false, error: "conflict", sha256 } as EditorFileReply;
    disk = one.content;
    return { ok: true, sha256: await digestOf(disk) };
  });
  const state = { ...files.getState(), opened: true, linked: true };
  vi.spyOn(files, "getState").mockReturnValue(state);
  vi.spyOn(files, "hold").mockReturnValue(() => {});
  const open = openFilesOf(files);
  await tick(() => open.open({ target: { path: "a.txt", line: 2, issue: null }, preview: false, talk: "/talk" }, { issue: null, candidates: [{ path: "a.txt", place: "main" }] }));
  const id = open.current()!.id;
  const machine = { machine_id: "mch_1", state: "online", paused: false, editor_rename: true } as never;
  const container = { ...PLACE, repository: "acme/web", state: "running" } as never;
  const client = { call: vi.fn(async () => ({ kind: "aborted" })) } as unknown as RouteClient<"R17">;
  const node = (working: boolean) => {
    const row = { machine_id: "mch_1", container_id: PLACE.session_id, session_id: "claude-1", agent_id: null, role: "organizer", ended_at: null, started_at: "2026-01-03T00:00:00.000Z", state: { kind: working ? "working" : "waiting" } };
    return (
      <SessionFeedContext value={{ ...NO_FEED, kind: "ready", rows: [{ row }], machines: [machine], containers: [container] } as unknown as SessionFeed}>
        <EditorPanel client={client} machine={machine} container={container} id={id} name="alpha" resume={null} onFind={() => {}} />
        <OpenFilesKeeper client={client} />
      </SessionFeedContext>
    );
  };
  const { host, rerender } = render(node(false));
  await tick();
  const tab = (): FileTab => {
    const file = open.current();
    if (file === null || !isRead(file)) throw new Error("ファイルを読めていない");
    return file;
  };
  const press = (name: string, at: ParentNode | null = host.querySelector('[data-part="editor"]')) => tick(() => click(buttonNamed(at as HTMLElement, name)));
  return {
    host,
    writes,
    tab,
    press,
    paths: () => open.list().map(({ path }) => path),
    /** メニューの項目を選ぶ */
    choose: async (item: string) => {
      const menu = host.querySelector<HTMLElement>(".nd-editor-bar-all")!;
      click(menu.querySelector(".nd-menu-button"));
      await tick(() => click([...menu.querySelectorAll(".nd-menu-name")].find((one) => one.textContent === item)!.closest("button")));
    },
    /** 描いている本文の末尾に打つ */
    type: (insert: string) =>
      tick(() => {
        const view = EditorView.findFromDOM(host.querySelector<HTMLElement>('[data-part="editor-code"] .cm-editor')!)!;
        view.dispatch({ changes: { from: view.state.doc.length, insert } });
      }),
    /** AI がファイルを書き換え、次の保存で当たる */
    change: (content: string) => void (disk = content),
    refuse: () => void (canWrite = false),
    work: (working: boolean) => tick(() => rerender(node(working))),
    dialog: () => host.querySelector("dialog"),
    text: (part: string) => host.querySelector(`[data-part="${part}"]`)?.textContent ?? null,
  };
}

const saveOf = (host: HTMLElement) => buttonNamed(host.querySelector<HTMLElement>('[data-part="editor-status"]')!, "保存")!;

// jsdom は文字の大きさを測れない。本文の部品が描いた後に測るときの、空の答えを足す
beforeAll(() => void (Range.prototype.getClientRects = () => [] as unknown as DOMRectList));

afterEach(() => {
  unmountAll();
  forgetSessionFiles();
  vi.restoreAllMocks();
});

describe("保存", () => {
  it("下の帯の「保存」は変更があるときだけ押せて、読んだときの要約値を添えて書き、保存済みに戻る", async () => {
    const at = await show();
    expect([saveOf(at.host).disabled, at.text("editor-state")]).toEqual([true, "保存済み"]);
    await at.type("three");
    expect([saveOf(at.host).disabled, at.text("editor-state")]).toEqual([false, "保存していない変更"]);
    await tick(() => click(saveOf(at.host)));
    await vi.waitFor(() => expect(at.writes).toEqual([{ op: "write", path: "a.txt", content: `${TEXT}three`, base: expect.any(String) }]));
    expect(at.writes[0]!.base).toBe(await digestOf(TEXT));
    await vi.waitFor(async () => (await tick(), expect(at.text("editor-state")).toBe("保存済み")));
  });

  it("会話が作業中の間は、本文を書けず、下の帯に「読むだけ」と出す", async () => {
    const at = await show();
    await at.type("three");
    await at.work(true);
    expect(at.host.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    expect([at.text("editor-state"), saveOf(at.host).disabled]).toEqual(["読むだけ", true]);
    await at.work(false);
    expect([at.text("editor-state"), saveOf(at.host).disabled]).toEqual(["保存していない変更", false]);
  });
});

describe("メニューの切り取りとコピー", () => {
  const clipboard = (writeText: (text: string) => Promise<void>) => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  afterEach(() => void Reflect.deleteProperty(navigator, "clipboard"));

  it("選んでいなければ、カーソルのある行を写し、切り取りはその行を消す", async () => {
    const written: string[] = [];
    clipboard(async (text) => void written.push(text));
    const at = await show();
    await at.choose("コピー");
    expect([written, at.tab().state.doc.toString()]).toEqual([["two"], TEXT]);
    await at.choose("切り取り");
    expect([written, at.tab().state.doc.toString()]).toEqual([["two", "two"], "one\n"]);
  });

  it("クリップボードに書けなければ、本文を消さずに知らせる", async () => {
    clipboard(() => Promise.reject(new DOMException("denied", "NotAllowedError")));
    const at = await show();
    await at.choose("切り取り");
    expect(at.text("editor-clipboard")).toContain("切り取らずに残しました");
    expect([at.tab().state.doc.toString(), at.text("editor-state")]).toEqual([TEXT, "保存済み"]);
  });
});

describe("AI の変更とぶつかったとき", () => {
  /** 自分の変更を、AI の変更に当てて保存しようとする */
  async function conflict() {
    const at = await show();
    await at.type("mine");
    at.change("theirs\n");
    await tick(() => click(saveOf(at.host)));
    await vi.waitFor(async () => (await tick(), expect(at.text("editor-conflict")).toContain("このファイルを AI が変更しました")));
    return at;
  }

  it("保存を止めて知らせ、差分の左に AI の変更、右に自分の変更を並べ、「AI の方を採る」で AI の変更に替わる", async () => {
    const at = await conflict();
    expect(saveOf(at.host).disabled).toBe(true);
    await at.press("差分を見る");
    await vi.waitFor(async () => (await tick(), expect(at.host.querySelector(".cm-merge-a")?.textContent).toContain("theirs")));
    expect(at.host.querySelector(".cm-merge-b")?.textContent).toContain("mine");
    expect(at.text("editor-diff")).toContain("左が AI の変更、右があなたの変更です");
    await at.press("AI の方を採る");
    await vi.waitFor(async () => (await tick(), expect(at.text("editor-merge")).toBeNull()));
    expect([at.tab().state.doc.toString(), at.text("editor-state")]).toEqual(["theirs\n", "保存済み"]);
  });

  it("「自分の変更で上書き」は、今の AI の版に重ねて自分の中身を書く", async () => {
    const at = await conflict();
    await at.press("自分の変更で上書き");
    await vi.waitFor(async () => (await tick(), expect(at.text("editor-state")).toBe("保存済み")));
    expect(at.writes.at(-1)).toEqual({ op: "write", path: "a.txt", content: `${TEXT}mine`, base: await digestOf("theirs\n") });
  });

  it("閉じるときの「保存して閉じる」は押せず、理由を出す。聞いている間に作業中になると、理由が替わる", async () => {
    const at = await conflict();
    await at.choose("閉じる");
    const save = () => buttonNamed(at.dialog()!, "保存して閉じる")!;
    expect([save().disabled, at.text("editor-close-blocked")]).toEqual([true, expect.stringContaining("AI が先にこのファイルを変更した")]);
    await at.work(true);
    expect([save().disabled, at.text("editor-close-blocked")]).toEqual([true, expect.stringContaining("Claude が作業中")]);
    await at.press("やめる", at.dialog());
    expect([at.dialog(), at.paths(), at.tab().state.doc.toString()]).toEqual([null, ["a.txt"], `${TEXT}mine`]);
  });
});

describe("閉じるときの確認", () => {
  it("変更が無ければ聞かずに閉じる", async () => {
    const at = await show();
    await at.choose("閉じる");
    expect([at.dialog(), at.paths()]).toEqual([null, []]);
  });

  it.each([
    ["やめる", ["a.txt"], 0],
    ["保存せずに閉じる", [], 0],
    ["保存して閉じる", [], 1],
  ] as const)("変更があれば 3 つから聞き、「%s」を選ぶと、残るタブは %j、書いた回数は %i になる", async (name, left, count) => {
    const at = await show();
    await at.type("mine");
    await at.choose("閉じる");
    expect([...at.dialog()!.querySelectorAll("button")].map((one) => one.textContent)).toEqual(["やめる", "保存せずに閉じる", "保存して閉じる"]);
    await at.press(name, at.dialog());
    await vi.waitFor(async () => (await tick(), expect(at.paths()).toEqual(left)));
    expect([at.dialog(), at.writes.length]).toEqual([null, count]);
  });

  it("保存して閉じるときに書けなければ、タブと書きかけを残して知らせる", async () => {
    const at = await show();
    await at.type("mine");
    at.refuse();
    await at.choose("閉じる");
    await at.press("保存して閉じる", at.dialog());
    await vi.waitFor(async () => (await tick(), expect(at.text("editor-note")).toContain("保存できませんでした")));
    expect([at.paths(), at.tab().state.doc.toString()]).toEqual([["a.txt"], `${TEXT}mine`]);
  });
});
