// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { KnownReposContext, QueuePanelBody, RunDetailBody } from "../src/screens/local/queue-panel.tsx";
import type { QueueItem, QueueRun, SessionQueue } from "../src/screens/local/queue-view.ts";
import { GithubRef, refParts, RefText } from "../src/ui/github-ref.tsx";
import { render, unmountAll } from "./support/render.tsx";

// PR と Issue の参照を GitHub へのリンクにする共通の部品と、進捗・実行の詳細での使い方（#1153）。値はどれも作り物

afterEach(unmountAll);

const NOW = Date.parse("2026-01-02T23:30:00.000Z");
const item = (name: string, result: string, over: Partial<QueueItem> = {}): QueueItem => ({ kind: "issue", repo: "acme-app", name, result, reason: null, title: null, position: null, waits: null, ...over });
const run = (issue: number, over: Partial<QueueRun> = {}): QueueRun => ({
  repo: "acme-app",
  issue,
  result: "stopped",
  step: "build",
  reason: null,
  pr: null,
  usd: 0,
  started_at: null,
  updated_at: "2026-01-02T23:00:00.000Z",
  steps: null,
  ...over,
});
const queueOf = (items: QueueItem[], runs: QueueRun[] = []): SessionQueue => ({ status_version: "1", state: "running", concurrency: 2, running: null, items, runs });
const hrefs = (host: Element): (string | null)[] => [...host.querySelectorAll("a[data-github-ref]")].map((a) => a.getAttribute("href"));

describe("refParts", () => {
  it("`#番号` は文のリポジトリ、`owner/name#番号` と GitHub の URL はそのリポジトリを指す", () => {
    const parts = refParts("#1004 と acme/plugins#6 と https://github.com/acme/api/pull/7 を見る", "acme/app");
    expect(parts.filter((p) => typeof p !== "string")).toEqual([
      { text: "#1004", repo: "acme/app", number: 1004 },
      { text: "acme/plugins#6", repo: "acme/plugins", number: 6 },
      { text: "https://github.com/acme/api/pull/7", repo: "acme/api", number: 7 },
    ]);
    expect(parts.map((p) => (typeof p === "string" ? p : p.text)).join("")).toBe("#1004 と acme/plugins#6 と https://github.com/acme/api/pull/7 を見る");
  });

  it("文のリポジトリが分からなければ `#番号` を文字のまま残す。`C#`・`&#123;`・`a/#1`・`#0` は参照にしない", () => {
    expect(refParts("#12 を見る", null)).toEqual(["#12 を見る"]);
    expect(refParts("C# と &#123; と a/#1 と #0", "acme/app").every((p) => typeof p === "string")).toBe(true);
  });
});

describe("GithubRef と RefText", () => {
  it("Issue と PR を /issues/<番号> の新しいタブで開くリンクにする。リポジトリが分からなければ文字だけ", () => {
    const { host } = render(
      <p>
        <GithubRef repo="acme/app" number={12} />
        <span data-plain="">
          <GithubRef repo={null} number={13} />
        </span>
        <RefText text="前工程 #14" repo="acme/app" />
      </p>,
    );
    const link = host.querySelector('a[data-github-ref="acme/app#12"]');
    expect(link?.getAttribute("href")).toBe("https://github.com/acme/app/issues/12");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(host.querySelector("[data-plain]")?.innerHTML).toBe("#13");
    expect(hrefs(host)).toEqual(["https://github.com/acme/app/issues/12", "https://github.com/acme/app/issues/14"]);
  });
});

describe("進捗の行と実行の詳細", () => {
  it("行の番号は、nd ランタイムが送った owner/name の Issue へのリンクで、行の押し先（実行の詳細）のリンクの外に置く", () => {
    const { host } = render(<QueuePanelBody queue={queueOf([item("#1023", "running", { github: "acme/app", title: "題" })])} receivedAt={null} halted={false} search="" now={NOW} />);
    const row = host.querySelector('[data-entry="acme-app/#1023"]')!;
    const ref = row.querySelector("a[data-github-ref]");
    expect(ref?.getAttribute("href")).toBe("https://github.com/acme/app/issues/1023");
    expect(ref?.textContent).toBe("#1023");
    // 押し先のリンクの中に GitHub のリンクを入れない（当たり判定を分ける）
    expect(ref?.closest(".nd-run-line")).toBeNull();
    expect(row.querySelector(".nd-run-line a")).toBeNull();
    expect(row.querySelector(".nd-run-line")?.getAttribute("href")).toBe("/?panel=run&repo=acme-app&issue=1023");
  });

  it("owner/name の無い古い行は、セッションとプロジェクトのリポジトリの短い名前から引く。サブリポジトリの行は、そのリポジトリを指す", () => {
    const queue = queueOf([item("#1", "running"), item("#6", "queued", { repo: "plugins", position: 1 })]);
    const { host } = render(
      <KnownReposContext value={{ session: "acme/acme-app", repositories: ["acme/acme-app", "acme/plugins"] }}>
        <QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} />
      </KnownReposContext>,
    );
    expect(hrefs(host.querySelector('[data-entry="acme-app/#1"]')!)).toEqual(["https://github.com/acme/acme-app/issues/1"]);
    expect(hrefs(host.querySelector('[data-entry="plugins/#6"]')!)).toEqual(["https://github.com/acme/plugins/issues/6"]);
  });

  it("owner/name が分からない古い行は、番号を文字だけで出し、行の押し先はそのまま", () => {
    const { host } = render(<QueuePanelBody queue={queueOf([item("#1", "running", { title: "題" })])} receivedAt={null} halted={false} search="" now={NOW} />);
    const row = host.querySelector('[data-entry="acme-app/#1"]')!;
    expect(row.querySelector("a[data-github-ref]")).toBeNull();
    // 番号の欄は、リンクのある行と同じく押し先のリンクの外に置く（#1674）
    expect(row.querySelector('[data-part="row-ref"]')?.textContent).toBe("#1");
    expect(row.querySelector('.nd-run-line [data-part="row-ref"]')).toBeNull();
    expect(row.querySelector(".nd-run-line")?.getAttribute("href")).toBe("/?panel=run&repo=acme-app&issue=1");
  });

  it("実行の詳細の題・PR・待ちの理由・理由の文の `#番号` を、行のリポジトリへのリンクにする", () => {
    const queue = queueOf(
      [item("#1023", "blocked", { github: "acme/app", title: "題", reason: "#1004 を先に直す", waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 1045 }, { repo: "acme/plugins", number: 6 }] }] })],
      [run(1023, { github: "acme/app", pr: 1029 })],
    );
    const { host } = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#1023" search="" />);
    expect(hrefs(host)).toEqual([
      "https://github.com/acme/app/issues/1023",
      "https://github.com/acme/app/issues/1045",
      "https://github.com/acme/plugins/issues/6",
      "https://github.com/acme/app/issues/1029",
      "https://github.com/acme/app/issues/1004",
    ]);
    expect(host.querySelector('[data-part="run-pr"] a')?.textContent).toBe("PR #1029");
  });

  it("owner/name が分からない古い行の実行の詳細は、文字だけで出して落ちない", () => {
    const queue = queueOf([item("#9", "stuck", { reason: "#8 を先に直す" })], [run(9, { pr: 10 })]);
    const { host } = render(<RunDetailBody queue={queue} halted={false} repo="acme-app" name="#9" search="" />);
    expect(hrefs(host)).toEqual([]);
    expect(host.textContent).toContain("PR #10");
    expect(host.textContent).toContain("#8 を先に直す");
  });
});
