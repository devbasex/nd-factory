import missionScenarioFiles from "@nd-factory/contracts/generated/mission-scenario-files.json" with { type: "json" };
import missionScenarios from "@nd-factory/contracts/generated/mission-scenarios.json" with { type: "json" };
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { createI18n } from "../src/i18n/context.ts";
import { LocalSessionHead } from "../src/screens/local/session-head.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { MissionStartPanel } from "../src/screens/mission/mission-start.tsx";
import { SetupContext } from "../src/screens/setup/setup-feed.ts";
import { SetupScreen } from "../src/screens/setup/setup.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// 「設定を進める」（#2200。docs/nd-factory/mission-scenarios.md）。開始のページと「⋯」に出す条件と、押すまで何も送らないこと。値はすべて作り物

const MACHINE = "mch_example";
const SESSION = "ses_example";
const ON = new Map([["mission_scenarios", true]]);
const OFF = new Map([["mission_scenarios", false]]);

// 読み出しは返事を待たせたままにする。書く操作が呼ばれれば calls に残る
const clientOf = (calls: string[]) => ({ call: (name: string) => (calls.push(name), new Promise(() => {})) }) as never;
const IO = { online: () => true, readTime: async () => null, device: null, clock: { epochMs: () => NOW } } as never;

const EN = createI18n("en", "UTC", () => NOW);

afterEach(unmountAll);

type StartOptions = { flags?: ReadonlyMap<string, boolean>; busy?: boolean; i18n?: typeof EN };
function openStart({ flags = ON, busy = false, i18n }: StartOptions = {}) {
  const onSend = vi.fn();
  const calls: string[] = [];
  const { host } = render(
    <FeatureFlagsContext value={flags}>
      <MissionStartPanel client={clientOf(calls)} io={IO} projectId="prj_example" onFill={vi.fn()} onSend={onSend} busy={busy} />
    </FeatureFlagsContext>,
    i18n,
  );
  return { host, onSend, calls, section: () => host.querySelector('[data-part="mission-scenarios"]') };
}

type HeadOptions = { flags?: ReadonlyMap<string, boolean>; consultation?: { mission: boolean } | null; sendable?: boolean };
function openMenu({ flags = ON, consultation = { mission: true }, sendable = true }: HeadOptions = {}) {
  const onSend = vi.fn();
  const session = { machine_id: MACHINE, container_id: SESSION, session_id: "organizer-1", name: "来期の方針", role: "organizer", started_at: "2026-01-02T00:00:00.000Z", last_chunk_at: null, place: { name: "ndf-home" }, state: null, status: null };
  const container = { machine_id: MACHINE, session_id: SESSION, project_id: "prj_example", repository: "acme/ndf-home", branch: null, name: "来期の方針", short_id: null, state: "running", consultation };
  const { host } = render(
    <FeatureFlagsContext value={flags}>
      <LocalSessionHead
        client={clientOf([])}
        io={IO}
        machine={null}
        session={session as never}
        branch={null}
        state="idle"
        ended={false}
        container={container as never}
        control={null}
        noticesDocked={false}
        reload={() => {}}
        panelToggle={null}
        detailToggle={null}
        onSend={sendable ? onSend : null}
        sending={false}
      />
    </FeatureFlagsContext>,
  );
  click(host.querySelector(".nd-head-menu .nd-menu-button"));
  // メニューが開いている印。ツールの項目はどのセッションにもある
  expect(buttonNamed(host, "ターミナルに接続")).toBeDefined();
  return { host, onSend, item: () => buttonNamed(host, "設定を進める") };
}

describe("送る文", () => {
  it("一覧のどれを押しても、コンテナに置くプラグインの Skill を起動する文を送る", () => {
    const files: Readonly<Record<string, string>> = missionScenarioFiles;
    const plugin = (JSON.parse(files[".claude-plugin/plugin.json"]!) as { name: string }).name;
    const { host, onSend } = openStart();
    for (const { id } of missionScenarios) {
      click(host.querySelector(`[data-mission-scenario="${id}"] button`));
      expect(onSend).toHaveBeenLastCalledWith(`/${plugin}:${id}`, "mission_scenarios");
      expect(files[`skills/${id}/SKILL.md`]).toBeDefined();
    }
    expect(onSend).toHaveBeenCalledTimes(missionScenarios.length);
  });
});

describe("開始のページ", () => {
  it("トグルが On なら一覧を出し、押すまで何も送らず、書く操作も呼ばない", () => {
    const { section, onSend, calls } = openStart();
    expect(section()?.textContent).toContain("設定を進める");
    expect(section()?.textContent).toContain("残っている設定を 1 つずつ案内します");
    expect(onSend).not.toHaveBeenCalled();
    expect(calls.filter((name) => !name.endsWith(".list"))).toEqual([]);
  });

  it("英語で使う人には、英語の見出しと名前を出す", () => {
    const { section } = openStart({ i18n: EN });
    expect(section()?.textContent).toContain("Continue the setup");
    expect(section()?.textContent).toContain("Initial setup");
  });

  it("送っている途中は押せない", () => {
    const { host, onSend } = openStart({ busy: true });
    click(buttonNamed(host, "初期設定"));
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([["Off", OFF], ["まだ読めていない", new Map<string, boolean>()]])("トグルが%sなら出さない", (_, flags) => {
    const { host, section } = openStart({ flags });
    // 開始のページそのものは出ている
    expect(host.querySelector('[data-part="new-thinking"]')).not.toBeNull();
    expect(section()).toBeNull();
  });
});

describe("会話の見出しの「⋯」", () => {
  it("項目を押すと一覧を開くだけで、一覧から選ぶと閉じて 1 回だけ送る", () => {
    const { host, onSend, item } = openMenu();
    click(item());
    const dialog = host.querySelector<HTMLElement>("dialog");
    expect(dialog?.textContent).toContain("残っている設定を 1 つずつ案内します");
    expect(onSend).not.toHaveBeenCalled();
    click(buttonNamed(dialog!, "初期設定"));
    expect(host.querySelector("dialog")).toBeNull();
    expect(onSend.mock.calls).toEqual([["/nd-factory:setup", "mission_scenarios"]]);
  });

  it.each<[string, HeadOptions]>([
    ["プロジェクトのセッション", { consultation: null }],
    ["テーマの相談", { consultation: { mission: false } }],
    ["トグルが Off のミッションのセッション", { flags: OFF }],
    ["文を渡せない（停止中など）ミッションのセッション", { sendable: false }],
  ])("%sには出さない", (_, options) => {
    expect(openMenu(options).item()).toBeUndefined();
  });
});

type SetupOptions = { flags?: ReadonlyMap<string, boolean>; remaining?: number; i18n?: typeof EN };
function openSetup({ flags = ON, remaining = 0, i18n }: SetupOptions = {}) {
  const calls: string[] = [];
  const client = clientOf(calls);
  const progress = { path: "first" as const, steps: [{ id: "session" as const, state: remaining === 0 ? ("done" as const) : ("blocked" as const) }], remaining, joined: [] };
  const setup = { progress, active: false, reload: () => {}, installations: [], auths: new Map(), passHome: () => {} };
  const { host } = render(
    <FeatureFlagsContext value={flags}>
      <SessionFeedContext value={{ ...NO_FEED, kind: "ready" }}>
        <SetupContext value={setup}>
          <SetupScreen client={client} clients={{ team: client, machine: client, session: client }} io={IO} frame={{ teams: [] } as never} online />
        </SetupContext>
      </SessionFeedContext>
    </FeatureFlagsContext>,
    i18n,
  );
  // セットアップのページそのものは出ている
  expect(host.querySelector(".nd-setup")).not.toBeNull();
  return { calls, section: () => host.querySelector('[data-part="setup-continue"]') };
}

// 押してからの動きは e2e/setup.spec.ts が確かめる
describe("セットアップの終わりのページの「残りの設定を続ける」", () => {
  it.each([["日本語", undefined, "残りの設定を続ける"], ["英語", EN, "Continue the remaining setup"]])("トグルが On なら%sで出し、書く操作を呼ばない", (_, i18n, name) => {
    const { section, calls } = openSetup(i18n === undefined ? {} : { i18n });
    expect(section()?.getAttribute("aria-label")).toBe(name);
    expect(calls.filter((name) => !/\.(get|list)$/.test(name))).toEqual([]);
  });

  it.each<[string, SetupOptions]>([
    ["トグルが Off", { flags: OFF }],
    ["トグルをまだ読めていない", { flags: new Map() }],
    ["ステップが残っている", { remaining: 1 }],
  ])("%sなら出さない", (_, options) => {
    const { section, calls } = openSetup(options);
    expect(section()).toBeNull();
    expect(calls).toEqual([]);
  });
});
