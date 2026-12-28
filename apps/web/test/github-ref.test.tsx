// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, describe, expect, it } from "vitest";
import { KnownReposContext, QueuePanelBody, RunDetailBody } from "../src/screens/local/queue-panel.tsx";
import type { QueueItem, QueueRun, SessionQueue } from "../src/screens/local/queue-view.ts";
import { type Approval, Material } from "../src/screens/shared/approval-material.tsx";
import { DecisionOutline } from "../src/screens/shared/decision-outline.tsx";
import { GithubRef, IssueRef, refParts, RefText } from "../src/ui/github-ref.tsx";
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

describe("持ち主を省いた `name#番号`（#1969）", () => {
  const refs = (text: string, repositories: string[]) => refParts(text, "acme/app", null, repositories).filter((p) => typeof p !== "string");

  it("登録したリポジトリの名前と 1 つだけ合えば、そのリポジトリを指す", () => {
    expect(refs("plugins#7043 と Plugins#2", ["acme/app", "acme/plugins"])).toEqual([
      { text: "plugins#7043", repo: "acme/plugins", number: 7043 },
      { text: "Plugins#2", repo: "acme/plugins", number: 2 },
    ]);
  });

  it.each([
    ["合うものが無い", ["acme/app"]],
    ["持ち主違いで 2 つ合う", ["acme/plugins", "example/plugins"]],
  ])("%sなら、文字のまま残す", (_name, repositories) => {
    expect(refs("plugins#7043", repositories)).toEqual([]);
  });

  it("`owner/name#番号` の後ろだけや、語の途中は当てない", () => {
    expect(refs("other/plugins#1 と a/b/plugins#2 と x-plugins#3 と plugins#4a", ["acme/plugins"])).toEqual([{ text: "other/plugins#1", repo: "other/plugins", number: 1 }]);
  });

  it("管理先が Redmine でも GitHub を指し、`redmine#番号` はチケットのままにする", () => {
    const redmine = { url: "https://redmine.example.com" };
    expect(refParts("plugins#7 redmine#8", "acme/app", redmine, ["acme/plugins", "acme/redmine"])).toEqual([{ text: "plugins#7", repo: "acme/plugins", number: 7 }, " ", { text: "#R8", redmine, number: 8 }]);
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

describe("管理先が Redmine のリポジトリ（#2357）", () => {
  const URL_OF = "https://redmine.example.com/r";
  const redmine = { url: URL_OF };
  const tracker = { kind: "redmine" as const, url: URL_OF };
  const known = { session: "acme/acme-app", repositories: ["acme/acme-app"] };
  /** リンクの文と行き先 */
  const links = (host: Element) => [...host.querySelectorAll("a[data-github-ref], a[data-redmine-ref]")].map((a) => [a.textContent, a.getAttribute("href")]);
  const panel = (queue: SessionQueue) => render(<KnownReposContext value={known}><QueuePanelBody queue={queue} receivedAt={null} halted={false} search="" now={NOW} /></KnownReposContext>).host;
  const detail = (queue: SessionQueue, name: string) => render(<KnownReposContext value={known}><RunDetailBody queue={queue} halted={false} repo="acme-app" name={name} search="" /></KnownReposContext>).host;

  it("文の `#R番号`・`redmine#番号`・`R#番号` と Redmine の URL は Redmine、`owner/name#番号` と GitHub の URL は GitHub を指し、裸の `#番号` は文字のまま残す", () => {
    const text = `#R1 redmine#2 R#3 ${URL_OF}/issues/4 acme/api#5 https://github.com/acme/api/pull/6 #7 #R0 x#R8 https://other.example.com/issues/9`;
    const { host } = render(<RefText text={text} repo="acme/app" redmine={redmine} />);
    expect(links(host)).toEqual([
      ["#R1", `${URL_OF}/issues/1`],
      ["#R2", `${URL_OF}/issues/2`],
      ["#R3", `${URL_OF}/issues/3`],
      [`${URL_OF}/issues/4`, `${URL_OF}/issues/4`],
      ["acme/api#5", "https://github.com/acme/api/issues/5"],
      ["https://github.com/acme/api/pull/6", "https://github.com/acme/api/issues/6"],
    ]);
    expect(host.textContent).toContain(" #7 #R0 x#R8 https://other.example.com/issues/9");
    // 管理先が GitHub なら、Redmine の書き方を参照にしない
    expect(refParts("#R1 redmine#2 R#3", "acme/app")).toEqual(["#R1 redmine#2 R#3"]);
  });

  it.each([[null], ["javascript:alert(1)"]])("URL が無いか形が外れていれば（%s）、リンクにせず番号だけを出す", (url) => {
    const { host } = render(<p><IssueRef repo="acme/app" redmine={{ url }} number={12} /> <RefText text="redmine#13" repo="acme/app" redmine={{ url }} /></p>);
    expect([host.textContent, links(host)]).toEqual(["#R12 #R13", []]);
    const row = panel(queueOf([item("#14", "queued", { github: "acme/acme-app", tracker: { kind: "redmine", url: null } })]));
    expect([row.querySelector('[data-part="row-ref"]')?.textContent, links(row)]).toEqual(["#R14", []]);
  });

  it("進捗の行は `#R番号` で Redmine を開き、GitHub で管理するリポジトリと管理先の届かない行は `#番号` のまま GitHub を開く", () => {
    const host = panel(queueOf([item("#5", "queued", { tracker, github: "acme/acme-app" }), item("#5", "queued", { repo: "tools", github: "acme/tools" })], [run(6, { tracker })]));
    const linkOf = (key: string) => links(host.querySelector(`[data-entry="${key}"]`)!);
    expect(linkOf("acme-app/#5")).toEqual([["#R5", `${URL_OF}/issues/5`]]);
    expect(linkOf("acme-app/#6")).toEqual([["#R6", `${URL_OF}/issues/6`]]);
    expect(linkOf("tools/#5")).toEqual([["#5", "https://github.com/acme/tools/issues/5"]]);
  });

  it("実行の詳細は、番号・待つ相手・確かめる元を Redmine へ、PR とほかのリポジトリの Issue を GitHub へ向け、理由の裸の番号はリンクにしない", () => {
    const waits = [{ kind: "blocked_by", issues: [{ repo: "acme/renamed", number: 8 }, { repo: "acme/api", number: 9 }] }];
    const host = detail(queueOf([item("#5", "blocked", { tracker, github: "acme/renamed", reason: "#1 と redmine#2 を先に直す", waits, verifies: [3] })], [run(5, { tracker, github: "acme/renamed", pr: 77 })]), "#5");
    expect(links(host)).toEqual([
      ["#R5", `${URL_OF}/issues/5`],
      ["#R8", `${URL_OF}/issues/8`],
      ["acme/api#9", "https://github.com/acme/api/issues/9"],
      ["PR #77", "https://github.com/acme/renamed/issues/77"],
      ["#R3", `${URL_OF}/issues/3`],
      ["#R2", `${URL_OF}/issues/2`],
    ]);
  });
});

describe("承認資料と判断資料の文の番号（#2359）", () => {
  const URL_OF = "https://redmine.example.com/r";
  const TEXT = "#R1 と redmine#2 と acme/tools#3 と #4";
  const SAMPLES = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item);
  const sample = (gate: Approval["gate"]): Approval => SAMPLES.find((a) => a.gate === gate && a.relay === null)!;
  const design = sample("design");
  const ask = sample("ask");
  const inDesign: Approval = { ...design, issues: ["acme/web#12"], material: { ...design.material!, summary: null, unreleased: TEXT, unverified: { state: "known", items: [{ what: TEXT, impact: "なし" }] } } };
  const inAsk: Approval = { ...ask, material: { ...ask.material!, ask: { ...ask.material!.ask!, blocked: TEXT, changes_if: TEXT, evidence: [{ ...ask.material!.ask!.evidence[0]!, kind: "issue", ref: "#4", url: null }] } } };
  /** 資料の全体の、Redmine へのリンクと、GitHub の Issue へのリンク */
  const linksIn = (approval: Approval) => {
    const { host } = render(<><DecisionOutline approval={approval} /><Material approval={approval} /></>);
    const all = [...host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href") ?? ""] as const);
    const under = (base: RegExp) => [...new Map(all.filter(([, href]) => base.test(href))).entries()];
    return { text: host.textContent, redmine: under(/^https?:\/\/redmine\./), github: under(/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\//) };
  };

  it.each([["承認資料", inDesign], ["判断資料", inAsk]])("%s の `#R番号` と `redmine#番号` は Redmine、`owner/name#番号` は GitHub を開き、裸の `#番号` はリンクにしない", (_name, approval) => {
    const { redmine, github } = linksIn({ ...approval, tracker: { kind: "redmine", url: URL_OF } });
    expect(redmine).toEqual(expect.arrayContaining([["#R1", `${URL_OF}/issues/1`], ["#R2", `${URL_OF}/issues/2`]]));
    expect(github).toEqual([["acme/tools#3", "https://github.com/acme/tools/issues/3"]]);
  });

  it("依頼の Issue と検証依頼の対象は、`#R番号` で Redmine を開く", () => {
    const tracker = { kind: "redmine" as const, url: URL_OF };
    expect(linksIn({ ...inDesign, tracker }).redmine).toContainEqual(["Issue #R12", `${URL_OF}/issues/12`]);
    const verify = linksIn({ ...sample("verify"), tracker });
    expect(verify.redmine.map(([, href]) => href)).toContain(`${URL_OF}/issues/123`);
    expect(verify.github).toEqual([]);
  });

  it.each([["承認資料", inDesign], ["判断資料", inAsk]])("%s で管理先の URL が無ければ、リンクにせず番号だけを出す", (_name, approval) => {
    const { text, redmine, github } = linksIn({ ...approval, tracker: { kind: "redmine", url: null } });
    expect(text).toContain("#R1 と #R2 と acme/tools#3 と #4");
    expect([redmine, github]).toEqual([[], [["acme/tools#3", "https://github.com/acme/tools/issues/3"]]]);
  });

  it.each([["承認資料", inDesign, "acme/web"], ["判断資料", inAsk, "acme/api"]])("%s に管理先が届かなければ（GitHub と前の nd ランタイム）、裸の `#番号` は今までどおり GitHub を開く", (_name, approval, repo) => {
    const { text, redmine, github } = linksIn(approval);
    expect(text).toContain("#R1 と redmine#2 と");
    expect(redmine).toEqual([]);
    expect(github).toContainEqual(["#4", `https://github.com/${repo}/issues/4`]);
  });
});
