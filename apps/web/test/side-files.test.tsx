// @vitest-environment jsdom
import type { EditorFileEntry, EditorFileMatch, EditorFileReply, EditorFileRequest, EditorRepository } from "@nd-factory/core/editor-files";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { forgetSessionFiles, sessionFilesOf } from "../src/screens/local/editor-connection.ts";
import type { FilesLinkOptions } from "../src/screens/local/editor-files-link.ts";
import { isRead, openFilesOf } from "../src/screens/local/editor-open-files.ts";
import { EDITOR_LINGER_MS } from "../src/screens/local/editor-state.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext, useForgetGoneFiles } from "../src/screens/local/session-feed.ts";
import { SideFiles } from "../src/screens/local/side-files.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";
import { io } from "./support/screen-io.ts";

// リポジトリのツリーを開き直したときに、前のツリーを先に出し、つながったら替えること（docs/nd-factory/detail/side-files.md）。
// 接続の持ち方は本物で、中継の 1 本だけを、つながる時を手で決める偽にする。リポジトリごとの行と検索の結果・開けない理由も見る。ツリーの見え方とキーボードの操作は e2e（side-files.spec.ts）が見る

type FakeLink = { readonly link: () => void; closed: boolean };
const relay = vi.hoisted(() => ({ links: [] as FakeLink[], disk: {} as Record<string, EditorFileEntry[]>, asked: [] as EditorFileRequest[], others: [] as EditorRepository[], found: [] as string[], matches: [] as EditorFileMatch[] }));
vi.mock("../src/screens/local/editor-files-link.ts", () => ({
  openEditor: async () => ({ editor_id: "edt_1", relay_url: "wss://relay.example.com/x", ticket: "EXAMPLE" }),
  connectFilesLink: (options: FilesLinkOptions) => {
    let linked: () => void = () => {};
    const ready = new Promise<void>((resolve) => (linked = resolve));
    const one: FakeLink = {
      closed: false,
      link: () => {
        linked();
        options.onLinked();
      },
    };
    relay.links.push(one);
    return {
      // 本物と同じく、つながる前の要求は、つながってから送る
      async request(request: EditorFileRequest): Promise<EditorFileReply> {
        await ready;
        relay.asked.push(request);
        // 本物と同じく、サブリポジトリがあれば、どの答えにも添える
        const others = relay.others.length === 0 ? {} : { others: relay.others };
        if (request.op === "read") return { ok: true, content: "1", sha256: "x", ...others };
        if (request.op === "find") return { ok: true, paths: relay.found, ...others };
        if (request.op === "grep") return { ok: true, matches: relay.matches, ...others };
        if (request.op !== "list") return { ok: true, ...others };
        const entries = relay.disk[request.path];
        return entries === undefined ? { ok: false, error: "not_found" } : { ok: true, entries, ...others };
      },
      close: () => void (one.closed = true),
    };
  },
}));

const PLACE = { machine_id: "mch_1", session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e911" };
const CONTAINER = { ...PLACE, repository: "acme/web", project_id: "prj_a", state: "running" };
const TALK = { machine_id: PLACE.machine_id, container_id: PLACE.session_id, session_id: "claude-1" };
const client = { call: vi.fn(async () => ({ kind: "aborted" })) } as unknown as RouteClient<"R17">;
const wait = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const file = (name: string): EditorFileEntry => ({ name, kind: "file" });
const folder = (name: string): EditorFileEntry => ({ name, kind: "directory" });

/** サイドバーにリポジトリ（kind が search なら検索）を出す */
async function openSide({ talk = TALK, kind = "workspace", state = "running", canRename = false, onChoose = () => {} }: { talk?: typeof TALK | null; kind?: "workspace" | "search"; state?: string; canRename?: boolean; onChoose?: () => void } = {}) {
  const feed = { ...NO_FEED, kind: "ready", machines: [{ machine_id: "mch_1", state: "online", paused: false, editor_rename: canRename }], containers: [{ ...CONTAINER, state }] } as unknown as SessionFeed;
  const { host } = render(
    <SessionFeedContext value={feed}>
      <SideFiles client={client} io={io as unknown as ScreenIo} kind={kind} talk={talk as never} name="alpha" onChoose={onChoose} onOpenEditor={() => {}} />
    </SessionFeedContext>,
  );
  await wait(10);
  return { host, row: (path: string) => host.querySelector(`[data-file="${path}"]`), names: () => [...host.querySelectorAll("[data-file]")].map((one) => one.getAttribute("data-file")) };
}
const lastLink = () => relay.links.at(-1)!;
async function link() {
  await act(async () => lastLink().link());
  await wait(10);
  // リポジトリが 2 つ以上なら、根の一覧の後に、主リポジトリの行の中を読む
  if (relay.others.length > 0) await wait(10);
}
const listed = () => relay.asked.flatMap((one) => (one.op === "list" ? [one.path] : []));
const read = () => sessionFilesOf(PLACE).listings.size;

/** 1 度ツリーを出して src を開き、サイドバーを替える */
async function openOnce() {
  const { row, names } = await openSide();
  expect(names()).toEqual([]);
  await link();
  click(row("src"));
  await wait(10);
  expect(names()).toEqual(["src", "src/env.ts", "README.md"]);
  unmountAll();
  relay.asked.length = 0;
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(relay, { links: [], asked: [], others: [], found: [], matches: [], disk: { "": [folder("src"), file("README.md")], src: [file("env.ts")] } });
});
afterEach(() => {
  unmountAll();
  forgetSessionFiles();
  vi.useRealTimers();
});

describe("リポジトリを開き直す", () => {
  it("つながるのを待たずに、開いていたフォルダーまで前のツリーを出し、つながったら新しい一覧へ替える", async () => {
    await openOnce();
    await wait(EDITOR_LINGER_MS);
    expect(lastLink().closed).toBe(true);
    relay.disk = { "": [folder("src"), file("README.md"), file("new.md")], src: [file("env.ts"), file("new.ts")] };

    const { names } = await openSide();
    expect([names(), relay.links.length, listed()]).toEqual([["src", "src/env.ts", "README.md"], 2, []]);
    await link();
    expect(names()).toEqual(["src", "src/env.ts", "src/new.ts", "new.md", "README.md"]);
    expect(listed()).toEqual(["", "src"]);
  });

  it("前のツリーにあって消えたフォルダーは、読みに行かずに外す", async () => {
    await openOnce();
    await wait(EDITOR_LINGER_MS);
    relay.disk = { "": [file("README.md")] };
    const { names } = await openSide();
    await link();
    expect([names(), listed()]).toEqual([["README.md"], [""]]);
  });

  it("残した接続の間なら、同じ接続で、前のツリーを出してから読み直す", async () => {
    await openOnce();
    await wait(EDITOR_LINGER_MS - 1000);
    relay.disk[""] = [folder("src")];
    const { names } = await openSide();
    await wait(10);
    expect([names(), relay.links.length, listed()]).toEqual([["src", "src/env.ts"], 1, ["", "src"]]);
  });

  it("つなぎ直す間に押したファイルは、つながった後に開く", async () => {
    await openOnce();
    await wait(EDITOR_LINGER_MS);
    const { row } = await openSide();
    click(row("src/env.ts"));
    await wait(10);
    const opened = () => openFilesOf(sessionFilesOf(PLACE)).list().map((one) => [one.path, isRead(one)]);
    expect([opened(), relay.asked]).toEqual([[["src/env.ts", false]], []]);
    await link();
    // 本文の組み立て（CodeMirror）を読み込む間は、本物の時間で待つ
    vi.useRealTimers();
    await vi.waitFor(() => expect(opened()).toEqual([["src/env.ts", true]]), { timeout: 20_000 });
  });
});

describe("リポジトリが 2 つ以上あるとき", () => {
  beforeEach(() => {
    relay.others = [{ repo: "acme/api", cloned: true }, { repo: "acme/later", cloned: false }];
    relay.disk["/acme/api"] = [file("README.md")];
  });

  it("リポジトリの行を並べ、主リポジトリだけを開いて始める。閉じているリポジトリは、開くまで読まない", async () => {
    const { row, names } = await openSide();
    await link();
    expect(names()).toEqual(["/acme/web", "src", "README.md", "/acme/api", "/acme/later"]);
    expect(listed()).toEqual([""]);
    expect([row("/acme/later")!.getAttribute("aria-disabled"), row("/acme/later")!.textContent]).toEqual(["true", expect.stringContaining("まだ clone されていません")]);
    click(row("/acme/api"));
    await wait(10);
    expect(names()).toEqual(["/acme/web", "src", "README.md", "/acme/api", "/acme/api/README.md", "/acme/later"]);
    expect([...new Set(listed())]).toEqual(["", "/acme/api"]);
  });

  it("AI の変更の印は、同じ名前のファイルのうち、変わったリポジトリの行だけに付ける", async () => {
    const { row } = await openSide();
    await link();
    click(row("/acme/api"));
    await wait(10);
    act(() => sessionFilesOf(PLACE).mark("/acme/api/README.md", true));
    expect(["/acme/api/README.md", "README.md"].map((path) => row(path)!.textContent!.includes("AI が変更"))).toEqual([true, false]);
  });

  it("主リポジトリを閉じて開き直しても、閉じたまま出す", async () => {
    const { row } = await openSide();
    await link();
    click(row("/acme/web"));
    await wait(10);
    unmountAll();
    const { names } = await openSide();
    expect(names()).toEqual(["/acme/web", "/acme/api", "/acme/later"]);
  });
});

// 現状固定（#3399）
describe("ツリーの読み込みと行の操作", () => {
  const press = (element: Element | null, key: string) => act(() => void element!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
  const shown = () => openFilesOf(sessionFilesOf(PLACE)).list().map((one) => [one.path, one.preview]);
  const failure = (host: HTMLElement) => host.querySelector('[data-part="files-failed"]');

  it("一覧を読めなかったフォルダーがあれば伝え、「もう一度」でそのフォルダーだけを読み直す", async () => {
    const src = relay.disk["src"]!;
    delete relay.disk["src"];
    const { host, row, names } = await openSide();
    await link();
    expect(failure(host)).toBeNull();
    click(row("src"));
    await wait(10);
    expect([names(), failure(host) === null]).toEqual([["src", "README.md"], false]);
    relay.disk["src"] = src;
    relay.asked.length = 0;
    click(failure(host)!.querySelector("button"));
    await wait(10);
    expect([names(), failure(host), listed()]).toEqual([["src", "src/env.ts", "README.md"], null, ["src"]]);
  });

  it("空のリポジトリでは空と伝え、根を読めなければ空とは言わない", async () => {
    relay.disk[""] = [];
    const empty = await openSide();
    await link();
    expect([empty.host.querySelectorAll(".nd-files > p.nd-note").length, failure(empty.host)]).toEqual([1, null]);
    unmountAll();
    forgetSessionFiles();
    relay.disk = {};
    const { host } = await openSide();
    await link();
    expect([host.querySelectorAll(".nd-files > p.nd-note").length, failure(host) === null]).toEqual([1, false]);
  });

  it("ファイルは、押すか Enter か Space で入れ替わるタブに、2 回押すと残るタブに開く", async () => {
    const { row } = await openSide();
    await link();
    press(row("README.md"), "Enter");
    await wait(10);
    expect(shown()).toEqual([["README.md", true]]);
    press(row("src"), " ");
    await wait(10);
    click(row("src/env.ts"));
    await wait(10);
    expect(shown()).toEqual([["src/env.ts", true]]);
    act(() => void row("src/env.ts")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    await wait(10);
    expect(shown()).toEqual([["src/env.ts", false]]);
  });

  it("行には、深さの分の字下げ・種類・開閉の印・選んだ印・場所の全体を付ける", async () => {
    const { host, row } = await openSide();
    await link();
    const looks = (path: string) => {
      const one = row(path) as HTMLElement;
      return [one.style.paddingInlineStart, one.dataset["fileKind"], one.dataset["chosen"], one.title, one.querySelector(".nd-files-mark")!.textContent, host.querySelector(`[id="${one.getAttribute("aria-labelledby")}"]`)!.textContent!.trim()];
    };
    expect(looks("src").slice(1)).toEqual(["directory", expect.any(String), "src", "▸", "src"]);
    click(row("src"));
    await wait(10);
    expect(looks("src")).toEqual(["calc(var(--space-2) + 0 * var(--space-3))", "directory", "true", "src", "▾", "src"]);
    expect(looks("src/env.ts")).toEqual(["calc(var(--space-2) + 1 * var(--space-3))", "file", "false", "src/env.ts", "", "env.ts"]);
  });

  it.each([
    ["フォルダーの中", [], ["src"], "src/env.ts", "src/new.ts", "src"],
    ["根", [], [], "README.md", "new.ts", ""],
    ["2 つ以上あるときの主リポジトリの根", [{ repo: "acme/api", cloned: true }], [], "README.md", "new.ts", ""],
    ["サブリポジトリ", [{ repo: "acme/api", cloned: true }], ["/acme/api"], "/acme/api/README.md", "/acme/api/new.ts", "/acme/api"],
  ] as const)("名前を変えると（%s）、そのフォルダーだけを読み直し、新しい行を選び直す", async (_where, others, opens, from, to, folderPath) => {
    relay.others = [...others];
    relay.disk["/acme/api"] = [file("README.md")];
    const { host, row, names } = await openSide({ canRename: true });
    await link();
    for (const path of opens) {
      click(row(path));
      await wait(10);
    }
    act(() => (row(from) as HTMLElement).focus());
    press(row(from), "F2");
    expect(host.querySelector("dialog")).not.toBeNull();
    click(buttonNamed(host.querySelector("dialog")!, "キャンセル"));
    act(() => (row(from) as HTMLElement).focus());
    relay.asked.length = 0;
    relay.disk[folderPath] = relay.disk[folderPath]!.map((one) => (from.endsWith(one.name) ? file("new.ts") : one));
    await act(async () => void (await openFilesOf(sessionFilesOf(PLACE)).rename(from, "new.ts")));
    await wait(100);
    expect([names().includes(from), row(to)?.getAttribute("data-chosen"), listed()]).toEqual([false, "true", [folderPath]]);
    expect(document.activeElement).toBe(row(to));
  });
});

describe("検索", () => {
  const search = async (label: string, query: string) => {
    const side = await openSide({ kind: "search" });
    await link();
    typeInto(side.host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!, query);
    // 打ち終えるのを待ってから探す
    await wait(500);
    return side.host;
  };

  it("中身の結果をファイルごとにまとめ、件数を出し、行を押すとその行を開く", async () => {
    relay.matches = [{ path: "src/env.ts", line: 4, text: "// env 4" }, { path: "src/env.ts", line: 42, text: "// env 42" }];
    const host = await search("中身", "env 4");
    expect(host.textContent).toContain("alpha のリポジトリの中だけを探します");
    const results = host.querySelector<HTMLElement>('[data-results="grep"]')!;
    expect(results.querySelector('[role="status"]')?.textContent).toBe("中身: 2 件");
    expect(results.querySelectorAll("li[data-file]")).toHaveLength(1);
    expect(results.querySelector("h3, h4")).toBeNull();
    click(buttonNamed(results, "42: // env 42"));
    await wait(10);
    expect(openFilesOf(sessionFilesOf(PLACE)).list()).toMatchObject([{ path: "src/env.ts", line: 42, preview: true }]);
  });

  it("リポジトリが 2 つ以上なら、結果をリポジトリごとに分ける", async () => {
    relay.others = [{ repo: "acme/api", cloned: true }];
    relay.found = ["src/env.ts", "/acme/api/src/env.ts"];
    const host = await search("ファイルの名前", "env.ts");
    const results = host.querySelector<HTMLElement>('[data-results="find"]')!;
    expect([...results.querySelectorAll('h1, h2, h3, h4, [role="heading"]')].map((one) => one.textContent)).toEqual(["web", "api"]);
    expect([...results.querySelectorAll("li[data-file]")].map((one) => one.textContent)).toEqual(["src/env.ts", "src/env.ts"]);
  });

  it("当たらなければ、見つからないことを出す", async () => {
    const host = await search("ファイルの名前", "無い名前");
    expect(host.querySelector('[data-results="find"] [role="status"]')?.textContent).toBe("ファイルの名前: 見つかりません");
  });
});

describe("開けないもの", () => {
  it.each([
    ["workspace", "会話を開くと、そのセッションのリポジトリを出します"],
    ["search", "会話を開くと、そのセッションのリポジトリの中を探せます"],
  ] as const)("会話を開いていなければ（%s）、選ぶ文と「セッションを選ぶ」を出す", async (kind, text) => {
    const onChoose = vi.fn();
    const { host } = await openSide({ talk: null, kind, onChoose });
    expect(host.textContent).toContain(text);
    click(buttonNamed(host, "セッションを選ぶ"));
    expect(onChoose).toHaveBeenCalledOnce();
  });

  it.each(["workspace", "search"] as const)("停止中のセッションでは（%s）、理由と「再開」を出し、つながない", async (kind) => {
    const { host } = await openSide({ kind, state: "stopped" });
    const block = host.querySelector<HTMLElement>('[data-editor-block="stopped"]')!;
    expect(block.textContent).toContain("停止中");
    expect(buttonNamed(block, "再開")).not.toBeNull();
    expect(host.querySelector('[role="tree"], input')).toBeNull();
    expect(relay.links).toEqual([]);
  });

  it.each([
    ["others", "ses_01935b4e-7c2a-7d10-8f3e-00000000e999", "自分の PC のセッションではない"],
    ["outside", "dev-9", "nd-factory の外で始めたセッション"],
  ])("自分の PC のコンテナに無いセッション（%s）では、リポジトリにも検索にも理由だけを出し、つながない", async (block, container_id, reason) => {
    for (const kind of ["workspace", "search"] as const) {
      const { host } = await openSide({ talk: { ...TALK, container_id }, kind });
      const notice = host.querySelector(`[data-editor-block="${block}"]`)!;
      expect(notice.textContent, kind).toContain(reason);
      expect(host.querySelector('button, [role="tree"], input'), kind).toBeNull();
      unmountAll();
    }
    expect(relay.links).toEqual([]);
  });

  it("外を指すリンクは出すが、押しても開かない", async () => {
    relay.disk[""] = [{ name: "linked", kind: "outside" }, file("README.md")];
    const { row, names } = await openSide();
    await link();
    expect(names()).toEqual(["linked", "README.md"]);
    expect(row("linked")!.getAttribute("aria-disabled")).toBe("true");
    click(row("linked"));
    await wait(10);
    expect(relay.asked.filter(({ op }) => op !== "watch")).toEqual([{ op: "list", path: "" }]);
  });
});

describe("前のツリーと残した接続を消す", () => {
  const TEAMS = [{ team_id: "team_a", name: "a" }] as never[];
  const PROJECTS = [{ project_id: "prj_a", team_id: "team_a" }] as never[];
  function Watch({ of: [containers, teams, projects] }: { of: Parameters<typeof useForgetGoneFiles> }) {
    useForgetGoneFiles(containers, teams, projects);
    return null;
  }
  const running = [CONTAINER] as never[];

  it.each<[string, () => void]>([
    ["サインアウト", () => forgetSessionFiles()],
    ["席を外れた", () => void render(<Watch of={[running, TEAMS, PROJECTS]} />).rerender(<Watch of={[running, [], []]} />)],
    ["セッションの停止", () => void render(<Watch of={[[{ ...CONTAINER, state: "stopped" }] as never[], TEAMS, PROJECTS]} />)],
  ])("%s", async (_when, happen) => {
    await openOnce();
    expect([lastLink().closed, read() > 0]).toEqual([false, true]);
    happen();
    expect([lastLink().closed, read()]).toEqual([true, 0]);
  });

  it("接続を切った後にセッションが止まっても、前のツリーを消す", async () => {
    await openOnce();
    await wait(EDITOR_LINGER_MS);
    expect(read()).toBeGreaterThan(0);
    render(<Watch of={[[{ ...CONTAINER, state: "stopped" }] as never[], TEAMS, PROJECTS]} />);
    expect(read()).toBe(0);
  });
});
