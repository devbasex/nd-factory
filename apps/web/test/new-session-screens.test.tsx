// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewSessionDialog, NewSessionWriterContext } from "../src/screens/local/new-session-dialog.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { SessionStartPanel } from "../src/screens/local/session-start.tsx";
import { click, render, unmountAll } from "./support/render.tsx";

// 新しいセッションのダイアログと開始の画面（#627）

const TEAM = "team_a";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SELF = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
const machine = (name: string, over: Record<string, unknown> = {}) => ({
  machine_id: `mch_${name}`,
  name,
  state: "online",
  paused: false,
  runtime_outdated: false,
  containers: "ready",
  enabled_team_ids: null,
  free_memory_bytes: 4 * 1024 ** 3,
  places: [],
  ...over,
});
const container = (sessionId: string, over: Record<string, unknown> = {}) => ({
  machine_id: MACHINE,
  session_id: sessionId,
  project_id: "prj_a",
  repository: "acme/web",
  branch: null,
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

const feedOf = (over: Partial<SessionFeed> = {}): SessionFeed => ({
  ...NO_FEED,
  kind: "ready",
  projects: [{ project_id: "prj_a", team_id: TEAM, name: "acme-web" }],
  repositories: [{ project_id: "prj_a", github_repo: "acme/web", primary: true }],
  ...over,
});

afterEach(unmountAll);

describe("新しいセッションのダイアログ", () => {
  const show = (feed: SessionFeed) =>
    render(
      <NewSessionWriterContext value={{ client: { call: vi.fn() }, io: { online: () => true } } as never}>
        <NewSessionDialog open onClose={() => {}} feed={feed} teamId={TEAM} owned={[{ team_id: TEAM }]} />
      </NewSessionWriterContext>,
    ).host;

  it("選べないマシンは理由を出し、空きの多いマシンを初めから選ぶ", () => {
    const machines = [machine("acme-small", { free_memory_bytes: 2 * 1024 ** 3 }), machine("acme-big", { free_memory_bytes: 16 * 1024 ** 3 }), machine("acme-off", { enabled_team_ids: ["team_b"] }), machine("acme-old", { containers: "docker_too_old" })];
    const host = show(feedOf({ machines: machines as never }));
    const select = [...host.querySelectorAll("select")].at(-1)!;
    expect(select.value).toBe("mch_acme-big");
    expect([...select.options].filter((o) => o.disabled).map((o) => o.value)).toEqual(["mch_acme-off", "mch_acme-old"]);
    const reasons = [...host.querySelectorAll("[data-machine-block]")].map((li) => li.textContent);
    expect(reasons).toEqual(["acme-off: このチームでの使用がオフです", "acme-old: Docker が古いです（26 以降が要ります）"]);
    // 公開リポジトリでは、書き込み権限のある人の Issue だけを開発すると知らせる
    expect(host.querySelector('[data-part="public-note"]')?.textContent).toContain("書き込み権限のある人が作成した Issue だけ");
    expect(host.querySelector('a[href="/t/team_a?item=projects&new=1"]')).not.toBeNull();
  });

  it("選べるマシンが無ければ、マシンの設定へ案内する", () => {
    const host = show(feedOf({ machines: [machine("acme-pc", { state: "offline" })] as never }));
    expect(host.querySelector('[data-part="no-machines"]')).not.toBeNull();
    expect(host.querySelector('[data-machine-block="offline"]')?.textContent).toBe("acme-pc: つながっていません");
  });
});

describe("開始の画面", () => {
  const reply = (items: unknown[]) => ({ kind: "response", result: { ok: true, results: [{ ok: true, items, next_cursor: null }] } });
  const show = (feed: SessionFeed, issues: unknown[] | null) => {
    const call = vi.fn(async () => (issues === null ? { kind: "network" } : reply(issues)));
    const onFill = vi.fn();
    const { host } = render(
      <SessionFeedContext value={feed}>
        <SessionStartPanel client={{ call } as never} machineId={MACHINE} containerId={SELF} onFill={onFill} />
      </SessionFeedContext>,
    );
    return { host, call, onFill };
  };
  const settle = () => act(async () => {});

  it("未着手の Issue があれば開発を勧め、押すと指示の文を入力欄へ渡すだけで送らない", async () => {
    const { host, call, onFill } = show(feedOf({ containers: [container(SELF)] as never }), [{}, {}]);
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("openIssues");
    expect(host.textContent).toContain("未着手の Issue があります（2 件）");
    click(host.querySelector("[data-suggestion]"));
    expect(onFill).toHaveBeenCalledWith("未着手の Issue を整理して、実行する順番の案を見せてください。確認後に開発を始めてください。");
    click(host.querySelector('[data-other="investigate"]'));
    expect(onFill).toHaveBeenLastCalledWith("次の不具合の原因を調査してください。");
    expect(call.mock.calls.map((c) => (c as unknown[])[0])).toEqual(["issue_candidates.list"]);
  });

  it("Issue が無ければ相談を勧める", async () => {
    const { host } = show(feedOf({ containers: [container(SELF)] as never }), []);
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("noIssues");
  });

  it("同じリポジトリを別のセッションが実行していれば、そのセッションを開くよう勧める", async () => {
    const other = "ses_01935b4e-7c2a-7d10-8f3e-00000000e402";
    const { host } = show(feedOf({ containers: [container(SELF), container(other)] as never }), [{}]);
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("runningElsewhere");
  });

  it("判定できないときは、分からないと示し、勧める作業を出さない", async () => {
    const { host } = show(feedOf({ containers: [container(SELF)] as never }), null);
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("unknown");
    expect(host.querySelector("[data-suggestion]")).toBeNull();
    expect(host.querySelector("[data-other]")).toBeNull();
  });
});
