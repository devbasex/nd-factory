// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { AcceptanceDetail, AcceptanceDetailScreen } from "../src/screens/local/acceptance-detail.tsx";
import type { AcceptanceList } from "../src/screens/local/acceptance-view.ts";
import { DetailTabContext } from "../src/screens/frame/detail-tab.ts";
import { createI18n } from "../src/i18n/context.ts";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { io } from "./support/screen-io.ts";
import { buttonNamed, NOW, render, unmountAll } from "./support/render.tsx";

// 受け入れテストの詳細（#2718。docs/nd-factory/human-checks.md の「詳細」）。値はどれも作り物

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";
const ON = new Map([["acceptance_tests", true]]);
const OFF = new Map([["acceptance_tests", false]]);

type Test = AcceptanceList["tests"][number];
const testOf = (over: Partial<Test> = {}): Test => ({
  test_id: "t-1",
  issue: 1,
  title: "通知から開く",
  url: "https://github.com/acme/web/issues/1",
  check: "通知を押すと、その承認待ちが開く",
  environment: { place: "phone", os: null, note: null },
  steps: null,
  document: null,
  waiting: null,
  truncated: [],
  started: null,
  delivery: null,
  approval_id: null,
  ...over,
});
const listOf = (tests: Test[], github = "acme/web"): AcceptanceList => ({ machine_id: MACHINE, session_id: SES, github, read_at: "2026-01-02T23:00:00.000Z", total: tests.length, url: `https://github.com/${github}/issues`, rest: 0, tests });
const page = (items: readonly AcceptanceList[]) => ({ kind: "response", result: { ok: true, results: [{ ok: true, items, next_cursor: null }] } }) as unknown as ApiReply;
const clientOf = (reply: ApiReply) => ({ call: vi.fn(async () => reply) });

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});
const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

type Options = { search?: string; reply?: ApiReply; online?: boolean; container?: object; locale?: "ja" | "en" };
async function detail(lists: readonly AcceptanceList[], { search = "?panel=test&repo=acme%2Fweb&item=t-1", reply = page(lists), online = true, container, locale = "ja" }: Options = {}) {
  const { host } = render(
    <FeatureFlagsContext value={ON}>
      <SessionFeedContext value={{ ...NO_FEED, containers: container === undefined ? [] : [{ machine_id: MACHINE, session_id: SES, state: "running", ...container } as never] }}>
        <AcceptanceDetail client={clientOf(reply) as never} io={{ ...io, device: null, online: () => online }} machineId={MACHINE} containerId={SES} search={search} back={false} />
      </SessionFeedContext>
    </FeatureFlagsContext>,
    createI18n(locale, "UTC", () => NOW),
  );
  await flush();
  return host;
}
const part = (host: HTMLElement, name: string) => host.querySelector(`[data-part="${name}"]`);
const guide = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-guide]");
const linksOf = (element: Element | null) => [...(element?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href"));

describe("詳細に出すもの", () => {
  it("確認すること・要る環境・元の Issue・手順・今の状態を出し、切った欄には続きを読む所を添える", async () => {
    const host = await detail([
      listOf([testOf({ environment: { place: "os_device", os: "macos", note: "macOS 15 以降" }, steps: { open: "https://staging.example.com/a", do: "通知を押す", expect: "詳細が開く" }, truncated: ["do"] })]),
    ]);
    expect(part(host, "acceptance-title")?.textContent).toBe("通知を押すと、その承認待ちが開く");
    expect(part(host, "acceptance-environment")?.textContent).toBe("特定の OS の実機：macOSmacOS 15 以降");
    expect(part(host, "acceptance-state")?.textContent).toBe("まだ始めていません");
    expect(part(host, "acceptance-waiting")).toBeNull();
    expect(host.querySelector('a[href="https://github.com/acme/web/issues/1"]')?.textContent).toBe("acme/web#1 通知から開く");
    expect([...guide(host)!.querySelectorAll("[data-line]")].map((line) => line.textContent)).toEqual(["開く所https://staging.example.com/a", "すること通知を押す（長いため途中まで。続きは Issue で読めます）", "よい状態詳細が開く"]);
  });

  it("手順書の無いテストには「手順書なし」の案内と、元の Issue へのリンクを出し、「テスト開始」を押せる", async () => {
    const host = await detail([listOf([testOf()])]);
    expect(guide(host)?.dataset["guide"]).toBe("none");
    expect(guide(host)?.textContent).toContain("手順書なし");
    expect(linksOf(guide(host))).toEqual(["https://github.com/acme/web/issues/1"]);
    expect(buttonNamed(host, "テスト開始")?.disabled).toBe(false);
  });

  it("テスト手順書を指すテストには、場所と見出しと、文書と GitHub へのリンクを出す。プロジェクトが分からなければ GitHub だけにする", async () => {
    const lists = [listOf([testOf({ document: { path: "docs/test guide.md", heading: "1. 通知" } })])];
    const github = "https://github.com/acme/web/blob/HEAD/docs/test%20guide.md";
    const host = await detail(lists, { container: { project_id: "prj_1", name: "S1" } });
    expect(guide(host)?.textContent).toContain("docs/test guide.md の「1. 通知」");
    expect(linksOf(guide(host))).toEqual([expect.stringMatching(/^\/p\/prj_1\/.*repo=acme%2Fweb&path=docs%2Ftest/), github]);
    expect(linksOf(guide(await detail(lists)))).toEqual([github]);
  });

  it.each([
    ["release", "リリースを待っています"],
    ["delivery", "届くのを待っています"],
    ["ai_check", "AI が確認しています"],
  ] as const)("%s を待つテストには、まだ始められないことと、待っているものを出し、始めるボタンを出さない", async (step, text) => {
    const host = await detail([listOf([testOf({ waiting: { for: step, note: "v2.4.0 が出ています" } })])]);
    expect([part(host, "acceptance-state")?.textContent, part(host, "acceptance-waiting")?.textContent]).toEqual(["まだ始められません", `${text}v2.4.0 が出ています`]);
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });

  it("人が始める前にオーガナイザーが頼んだテストには、答える所を出す", async () => {
    expect(part(await detail([listOf([testOf({ approval_id: APPROVAL })])]), "acceptance-state")?.textContent).toContain("「承認待ち・問い合わせ」で回答できます");
  });

  it("英語でも、訳した語で出る", async () => {
    const host = await detail([listOf([testOf()])], { locale: "en" });
    expect([part(host, "acceptance-state")?.textContent, guide(host)?.textContent]).toEqual(["Not started", expect.stringContaining("No test guide")]);
  });
});

describe("開くテストの選び方", () => {
  const both = [listOf([testOf({ check: "web の確認" })]), listOf([testOf({ check: "api の確認" })], "acme/api")];
  const opened = async (search: string, lists: readonly AcceptanceList[] = both) => part(await detail(lists, { search }), "acceptance-title")?.textContent ?? null;

  it("行の ID が同じでも、URL のリポジトリのテストだけを開く", async () => {
    expect(await opened("?panel=test&repo=acme%2Fweb&item=t-1")).toBe("web の確認");
    expect(await opened("?panel=test&repo=Acme%2FAPI&item=t-1")).toBe("api の確認");
    expect(await opened("?panel=test&repo=acme%2Fother&item=t-1")).toBeNull();
  });

  it("リポジトリの無い URL は、テストが 1 つに決まるときだけ開く", async () => {
    expect(await opened("?panel=test&item=t-1", both.slice(0, 1))).toBe("web の確認");
    expect(await opened("?panel=test&item=t-1")).toBeNull();
  });

  it("一覧に無いテストは、無いことを出す。まだ読めていない間は無いと言わない", async () => {
    const search = "?panel=test&repo=acme%2Fweb&item=t-9";
    expect((await detail(both, { search })).textContent).toContain("このテストは一覧にありません");
    const unread = { kind: "network" } as ApiReply;
    expect((await detail([], { search, reply: unread })).textContent).not.toContain("一覧にありません");
    expect((await detail([], { search, reply: unread, online: false })).textContent).toBe("オンラインになると表示できます");
  });
});

describe("フィーチャートグル", () => {
  const params = { machineId: MACHINE, containerId: SES, sessionId: "claude-1" };
  async function screen(flags: ReadonlyMap<string, boolean>) {
    const client = clientOf(page([listOf([testOf()])]));
    const tab = { named: vi.fn(), gone: vi.fn(), close: vi.fn() };
    const { host } = render(
      <FeatureFlagsContext value={flags}>
        <DetailTabContext value={tab}>
          <AcceptanceDetailScreen {...({ client, io: { ...io, device: null }, params } as unknown as ComponentProps<typeof AcceptanceDetailScreen>)} />
        </DetailTabContext>
      </FeatureFlagsContext>,
      {},
      "/?panel=test&repo=acme%2Fweb&item=t-1",
    );
    await flush();
    return { host, client, tab };
  }

  it("On なら、タブの題を付けて詳細を出す", async () => {
    const { host, tab } = await screen(ON);
    expect(part(host, "acceptance-detail")).not.toBeNull();
    expect(tab.named).toHaveBeenLastCalledWith("#1 通知から開く");
    expect(tab.close).not.toHaveBeenCalled();
  });

  it("Off なら、読まず、何も出さずにタブを外す。まだ値を読めていない間は、外さずに待つ", async () => {
    const off = await screen(OFF);
    expect([off.host.textContent, off.client.call.mock.calls.length, off.tab.close.mock.calls.length]).toEqual(["", 0, 1]);
    const unread = await screen(new Map());
    expect([unread.host.textContent, unread.client.call.mock.calls.length, unread.tab.close.mock.calls.length]).toEqual(["", 0, 0]);
  });
});
