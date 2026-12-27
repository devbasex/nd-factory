// @vitest-environment jsdom
import type { EditorFileEntry, EditorFileReply, EditorFileRequest } from "@nd-factory/core/editor-files";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { forgetSessionFiles, sessionFilesOf } from "../src/screens/local/editor-connection.ts";
import type { FilesLinkOptions } from "../src/screens/local/editor-files-link.ts";
import { isRead, openFilesOf } from "../src/screens/local/editor-open-files.ts";
import { EDITOR_LINGER_MS } from "../src/screens/local/editor-state.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext, useForgetGoneFiles } from "../src/screens/local/session-feed.ts";
import { SideFiles } from "../src/screens/local/side-files.tsx";
import { click, render, unmountAll } from "./support/render.tsx";

// リポジトリのツリーを開き直したときに、前のツリーを先に出し、つながったら替えること（docs/nd-factory/detail/side-files.md）。
// 接続の持ち方は本物で、中継の 1 本だけを、つながる時を手で決める偽にする。ツリーの見え方と操作は e2e（side-files.spec.ts）が見る

type FakeLink = { readonly link: () => void; closed: boolean };
const relay = vi.hoisted(() => ({ links: [] as FakeLink[], disk: {} as Record<string, EditorFileEntry[]>, asked: [] as EditorFileRequest[] }));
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
        if (request.op === "read") return { ok: true, content: "1", sha256: "x" };
        if (request.op !== "list") return { ok: true };
        const entries = relay.disk[request.path];
        return entries === undefined ? { ok: false, error: "not_found" } : { ok: true, entries };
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
async function openSide({ talk = TALK, kind = "workspace" }: { talk?: typeof TALK; kind?: "workspace" | "search" } = {}) {
  const feed = { ...NO_FEED, kind: "ready", machines: [{ machine_id: "mch_1", state: "online", paused: false }], containers: [CONTAINER] } as unknown as SessionFeed;
  const { host } = render(
    <SessionFeedContext value={feed}>
      <SideFiles client={client} io={{} as ScreenIo} kind={kind} talk={talk as never} name="alpha" onChoose={() => {}} onOpenEditor={() => {}} />
    </SessionFeedContext>,
  );
  await wait(10);
  return { host, row: (path: string) => host.querySelector(`[data-file="${path}"]`), names: () => [...host.querySelectorAll("[data-file]")].map((one) => one.getAttribute("data-file")) };
}
const lastLink = () => relay.links.at(-1)!;
async function link() {
  await act(async () => lastLink().link());
  await wait(10);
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
  Object.assign(relay, { links: [], asked: [], disk: { "": [folder("src"), file("README.md")], src: [file("env.ts")] } });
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

describe("開けないもの", () => {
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
