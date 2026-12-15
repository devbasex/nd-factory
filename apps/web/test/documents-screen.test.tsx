import { act, useState } from "react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { DocumentsScreen } from "../src/screens/documents/documents.tsx";
import { DocumentSideContext } from "../src/screens/documents/side-slot.ts";
import { click, NOW, render, unmountAll } from "./support/render.tsx";

// R22 プロジェクトの文書（docs/nd-factory/detail/documents.md の「画面」）

type Row = Record<string, unknown>;
const PROJECT_ID = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };

const repository = (github_repo: string, primary: boolean) => ({ repo_id: `repo_${github_repo}`, project_id: PROJECT_ID, github_repo, primary, doc_branch: null, doc_paths: ["docs"] });
const doc = (path: string, title: string, over: Row = {}) => ({ kind: "document", depth: 0, title, path, format: "markdown", size: 10, listed: true, ...over });
const SET = {
  project_id: PROJECT_ID,
  repository: "acme/web",
  branch: "main",
  commit: COMMIT,
  committed_at: "2026-01-02T03:04:05.000Z",
  documents: [doc("docs/a.md", "要求"), { kind: "group", depth: 0, title: "詳細" }, doc("docs/b.md", "構成", { depth: 1 }), { kind: "missing", depth: 0, title: "消えた章", path: "docs/x.md" }, doc("docs/z.md", "メモ", { listed: false })],
  outline_errors: [] as string[],
  truncated: false,
  untitled: 0,
};
const TEXT: Record<string, Row> = {
  "docs/a.md": { format: "markdown", text: "# 要求の題\n\n## 目的\n\n[構成へ](b.md)\n" },
  "docs/b.md": { format: "markdown", text: "# 構成の題\n" },
  "docs/z.md": { format: "html", text: "<h1>そのまま</h1>" },
};

type Handler = (item: Row) => unknown;
const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
const refused = (status: number, reason: string) => ({ ok: false, status, reason });

const io = (online: boolean): ScreenIo => ({
  online: () => online,
  readTime: async () => null,
  device: null,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

// 枠の左の列の代わり
function Frame({ client, online }: { client: RouteClient<"R22">; online: boolean }) {
  const [side, setSide] = useState<HTMLElement | null>(null);
  const location = useLocation();
  return (
    <>
      <aside ref={setSide} />
      <DocumentSideContext value={side}>
        <DocumentsScreen client={client} io={io(online)} role="unknown" frame={{ projectNames: new Map(), projectTeams: new Map(), teams: [], role: () => "unknown" }} self={null} params={{ projectId: PROJECT_ID }} />
      </DocumentSideContext>
      <output>{location.pathname + location.search}</output>
    </>
  );
}

async function open(search = "", over: Record<string, Handler> = {}, online = true) {
  vi.stubGlobal("scrollTo", () => {});
  Element.prototype.scrollIntoView = () => {};
  const calls: { name: string; item: Row }[] = [];
  const handlers: Record<string, Handler> = {
    "repositories.list": () => list([repository("acme/docs", false), repository("acme/web", true)]),
    "documents.list": (item) => list([{ ...SET, repository: item["repository"] }]),
    "documents.get": (item) => ({ ok: true, item: { ...item, ...TEXT[String(item["path"])] } }),
    ...over,
  };
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return { kind: "response", status: 200, result: { ok: true, results: [handlers[name]!(items[0]!)] }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R22">;
  const { host } = render(<Frame client={client} online={online} />, {}, `/p/${PROJECT_ID}/docs${search}`);
  await settle();
  return { host, calls, side: host.querySelector("aside")!, body: host.querySelector(".nd-docs-body") };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe("プロジェクトの文書", () => {
  it("何も選ばずに開くと、メインのリポジトリの最初の文書を、一覧と同じコミットで読む", async () => {
    const { host, calls, body } = await open();
    expect(body?.querySelector("h2")?.textContent).toBe("要求の題");
    expect(calls.filter((c) => c.name === "documents.get").map((c) => c.item)).toEqual([{ project_id: PROJECT_ID, repository: "acme/web", commit: COMMIT, path: "docs/a.md" }]);
    const version = host.querySelector(".nd-docs-version");
    expect(version?.textContent).toContain("main");
    expect(version?.querySelector("code")?.textContent).toBe(COMMIT.slice(0, 7));
    expect(version?.querySelector("time")?.getAttribute("datetime")).toBe(SET.committed_at);
  });

  it("左の列に目次の順で並べ、無いファイルは押せず、目次に無い文書は末尾に分ける", async () => {
    const { side } = await open();
    const links = [...side.querySelectorAll("li a")];
    expect(links.map((a) => a.textContent)).toEqual(["要求", "構成", "メモ"]);
    expect(links[0]?.getAttribute("aria-current")).toBe("page");
    expect(side.querySelector("[data-missing]")?.textContent).toBe("消えた章（このバージョンにはありません）");
    expect(side.querySelector("[data-missing]")?.closest("a")).toBeNull();
    expect(side.querySelector("h2")?.textContent).toBe("目次に無い文書");
  });

  it("本文のリンクと前後の文書で、同じリポジトリの文書へ移る", async () => {
    const { host } = await open();
    click([...host.querySelectorAll(".nd-docs-body a")].find((a) => a.textContent === "構成へ"));
    await settle();
    expect(host.querySelector(".nd-docs-body h2")?.textContent).toBe("構成の題");
    expect(host.querySelector("output")?.textContent).toBe(`/p/${PROJECT_ID}/docs?repo=acme%2Fweb&path=docs%2Fb.md`);
    expect(host.querySelector('a[rel="next"]')?.textContent).toContain("メモ");
    click(host.querySelector('a[rel="prev"]'));
    await settle();
    expect(host.querySelector(".nd-docs-body h2")?.textContent).toBe("要求の題");
    expect(host.querySelector('a[rel="prev"]')).toBeNull();
  });

  it("文書の見出しを目次に並べる", async () => {
    const { host } = await open();
    expect([...host.querySelectorAll(".nd-docs-contents a")].map((a) => a.textContent)).toEqual(["要求の題", "目的"]);
  });

  it("HTML の文書は、要素にせずソースの文字で出す", async () => {
    const { body } = await open("?repo=acme/web&path=docs/z.md");
    expect(body?.querySelector("h1")).toBeNull();
    expect(body?.textContent).toContain("<h1>そのまま</h1>");
  });

  it("リポジトリを選び替えると、そのリポジトリの文書を読む", async () => {
    const { side, calls, host } = await open();
    const select = side.querySelector("select")!;
    expect(select.value).toBe("acme/web");
    act(() => {
      select.value = "acme/docs";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(calls.filter((c) => c.name === "documents.list").map((c) => c.item["repository"])).toEqual(["acme/web", "acme/docs"]);
    expect(host.querySelector("output")?.textContent).toContain("repo=acme%2Fdocs");
  });

  it.each([
    [409, "documents_unreadable"],
    [503, "github_rate_limited"],
    [409, "version_not_found"],
  ])("一覧を読めなければ、理由を出す（%i %s）", async (status, reason) => {
    const { host } = await open("", { "documents.list": () => refused(status, reason) });
    expect(host.querySelector('[data-state="error"]')?.getAttribute("data-reason")).toBe(reason);
    expect(host.querySelector(".nd-docs-body")).toBeNull();
  });

  it("大きすぎる文書は開かず、GitHub で開くリンクを出す", async () => {
    const { host } = await open("", { "documents.get": () => refused(409, "document_too_large") });
    expect(host.querySelector('[data-reason="document_too_large"]')).not.toBeNull();
    expect([...host.querySelectorAll("a")].find((a) => a.textContent === "GitHub で開く")?.href).toBe(`https://github.com/acme/web/blob/${COMMIT}/docs/a.md`);
  });

  it("一覧に無いパスは API に送らず、見つからないと出す", async () => {
    const { host, calls } = await open("?repo=acme/web&path=src/secret.ts");
    expect(host.querySelector('[data-reason="document_not_found"]')).not.toBeNull();
    expect(calls.map((c) => c.name)).not.toContain("documents.get");
  });

  it("見る権限の無いプロジェクトは、見つからないと出す", async () => {
    const { host } = await open("", { "repositories.list": () => refused(404, "not_found") });
    expect(host.querySelector('[data-state="notFound"]')).not.toBeNull();
  });

  it("文書が 1 つも無ければ、置き場の変え方を出す", async () => {
    const { host } = await open("", { "documents.list": () => list([{ ...SET, documents: [] }]) });
    expect(host.querySelector('[data-state="empty"]')?.textContent).toContain("文書の場所");
  });

  it("目次の形の誤り・件数の上限・題の無い文書を、一覧の上に知らせる", async () => {
    const { side } = await open("", { "documents.list": () => list([{ ...SET, outline_errors: ["docs/nd-docs.json"], truncated: true, untitled: 3 }]) });
    const notes = [...side.querySelectorAll('[role="note"]')].map((n) => n.textContent);
    expect(notes).toHaveLength(3);
    expect(notes[0]).toContain("docs/nd-docs.json");
    expect(notes[2]).toContain("3 件");
  });

  it("つながっていなければ読みに行かない", async () => {
    const { host, calls } = await open("", {}, false);
    expect(host.querySelector('[data-state="offlineNotCached"]')).not.toBeNull();
    expect(calls).toEqual([]);
  });
});
