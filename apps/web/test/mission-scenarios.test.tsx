import missionScenarioFiles from "@nd-factory/contracts/generated/mission-scenario-files.json" with { type: "json" };
import missionScenarios from "@nd-factory/contracts/generated/mission-scenarios.json" with { type: "json" };
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { createI18n } from "../src/i18n/context.ts";
import type { MessageKey } from "../src/i18n/translate.ts";
import { LocalSessionHead } from "../src/screens/local/session-head.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { hasScenarioPanel, ScenarioPanel } from "../src/screens/mission/mission-scenarios.tsx";
import { SetupContext } from "../src/screens/setup/setup-feed.ts";
import { SetupScreen } from "../src/screens/setup/setup.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

// 「設定を進める」（#2200。docs/nd-factory/mission-scenarios.md）。サブパネルの「シナリオ」と「⋯」に出す条件と、押すまで何も送らないこと。値はすべて作り物

const MACHINE = "mch_example";
const SESSION = "ses_example";
const ON = new Map([["mission_scenarios", true], ["development_start", true]]);
const BOTH = new Map([["onboarding", true], ["mission_scenarios", true]]);
const OFF = new Map([["mission_scenarios", false]]);

// 読み出しは返事を待たせたままにする。書く操作が呼ばれれば calls に残る
const clientOf = (calls: string[]) => ({ call: (name: string) => (calls.push(name), new Promise(() => {})) }) as never;
const IO = { online: () => true, readTime: async () => null, device: null, clock: { epochMs: () => NOW } } as never;

const EN = createI18n("en", "UTC", () => NOW);

afterEach(unmountAll);

type PanelOptions = { flags?: ReadonlyMap<string, boolean>; blocked?: MessageKey | null; sending?: boolean; i18n?: typeof EN };
function openPanel({ flags = ON, blocked = null, sending = false, i18n }: PanelOptions = {}) {
  const onSend = vi.fn();
  const { host } = render(
    <FeatureFlagsContext value={flags}>
      <ScenarioPanel blocked={blocked} sending={sending} onSend={onSend} />
    </FeatureFlagsContext>,
    i18n,
  );
  const row = (id: string) => host.querySelector<HTMLButtonElement>(`:is([data-mission-scenario="${id}"], [data-scenario="${id}"]) > .nd-scenario-row`)!;
  return { host, onSend, row, setup: () => host.querySelector('[data-part="mission-scenarios"]'), making: () => host.querySelector('[data-part="new-making"]') };
}

type HeadOptions = { flags?: ReadonlyMap<string, boolean>; opens?: boolean };
function openMenu({ flags = ON, opens = true }: HeadOptions = {}) {
  const onScenarios = vi.fn();
  const session = { machine_id: MACHINE, container_id: SESSION, session_id: "organizer-1", name: "来期の方針", role: "organizer", started_at: "2026-01-02T00:00:00.000Z", last_chunk_at: null, place: { name: "ndf-home" }, state: null, status: null };
  const container = { machine_id: MACHINE, session_id: SESSION, project_id: "prj_example", repository: "acme/ndf-home", branch: null, name: "来期の方針", short_id: null, state: "running", consultation: { mission: true } };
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
        onScenarios={opens ? onScenarios : null}
      />
    </FeatureFlagsContext>,
  );
  click(host.querySelector(".nd-head-menu .nd-menu-button"));
  // メニューが開いている印。ツールの項目はどのセッションにもある
  expect(buttonNamed(host, "ターミナルに接続")).toBeDefined();
  return { onScenarios, item: (name = "設定を進める") => buttonNamed(host, name) };
}

describe("送る文", () => {
  it("一覧のどれを押しても、コンテナに置くプラグインの Skill を起動する文を送る", () => {
    const files: Readonly<Record<string, string>> = missionScenarioFiles;
    const plugin = (JSON.parse(files[".claude-plugin/plugin.json"]!) as { name: string }).name;
    const { host, onSend } = openPanel();
    for (const { id } of missionScenarios) {
      click(host.querySelector(`[data-mission-scenario="${id}"] > .nd-scenario-row`));
      expect(onSend).toHaveBeenLastCalledWith(`/${plugin}:${id}`, "mission_scenarios");
      expect(files[`skills/${id}/SKILL.md`]).toBeDefined();
    }
    expect(onSend).toHaveBeenCalledTimes(missionScenarios.length);
  });
});

describe("「シナリオ」のパネル", () => {
  it("トグルごとに一覧を出し、押すまで何も送らない", () => {
    const both = openPanel({ flags: BOTH });
    expect(both.making()?.getAttribute("aria-label")).toBe("新しく作成");
    expect(both.setup()?.textContent).toContain("残っている設定を 1 つずつ案内します");
    expect(both.onSend).not.toHaveBeenCalled();
    const setupOnly = openPanel({ flags: ON });
    expect([setupOnly.making(), setupOnly.setup() !== null]).toEqual([null, true]);
    const makingOnly = openPanel({ flags: new Map([["onboarding", true], ["mission_scenarios", false]]) });
    expect([makingOnly.making() !== null, makingOnly.setup()]).toEqual([true, null]);
  });

  it("「開発を始める」は、トグル development_start が On のときだけ並べる", () => {
    expect(openPanel().row("start-development").textContent).toContain("開発を始める");
    const off = openPanel({ flags: new Map([["mission_scenarios", true], ["development_start", false]]) });
    expect(off.row("start-development")).toBeNull();
    expect(off.row("setup")).not.toBeNull();
  });

  it("「新しく作成」は、選んだ行にだけ作りたいものの欄を出し、「始める」で今と同じ文を送る", () => {
    const { host, onSend, row } = openPanel({ flags: BOTH });
    expect(host.querySelector("textarea")).toBeNull();
    click(row("browser-game"));
    click(row("free"));
    expect(host.querySelectorAll("textarea")).toHaveLength(1);
    expect(onSend).not.toHaveBeenCalled();
    click(buttonNamed(host, "始める"));
    typeInto(host.querySelector("textarea")!, " 岩をよけるゲーム ");
    click(buttonNamed(host, "始める"));
    expect(onSend.mock.calls).toEqual([
      ["シナリオ「自由」（free）で始める", "onboarding"],
      ["シナリオ「自由」（free）で始める\n作りたいもの: 岩をよけるゲーム", "onboarding"],
    ]);
  });

  it("英語で使う人には、英語の見出しと名前を出す", () => {
    const { setup } = openPanel({ i18n: EN });
    expect(setup()?.textContent).toContain("Continue the setup");
    expect(setup()?.textContent).toContain("Initial setup");
  });

  it.each<[MessageKey, string]>([
    ["screens.mission.blocked.working", "応答中のため、始められません"],
    ["screens.mission.blocked.stopped", "停止中のため、始められません"],
    ["screens.mission.blocked.offline", "オフラインのため、始められません"],
  ])("%s の間は押せず、理由を出して行の説明にもする", (blocked, reason) => {
    const { host, onSend, row } = openPanel({ flags: BOTH, blocked });
    for (const id of ["setup", "browser-game"]) {
      expect(row(id).disabled).toBe(true);
      expect(host.querySelector(`#${CSS.escape(row(id).getAttribute("aria-describedby")!)}`)?.textContent).toContain(reason);
      click(row(id));
    }
    expect(onSend).not.toHaveBeenCalled();
  });

  it("送っている途中は押せない", () => {
    expect(openPanel({ sending: true }).row("setup").disabled).toBe(true);
  });
});

describe("「シナリオ」を出す会話", () => {
  const MISSION = { consultation: { mission: true } };
  it.each<[string, Parameters<typeof hasScenarioPanel>[0], ReadonlyMap<string, boolean>, boolean]>([
    ["ミッションのセッション", MISSION, ON, true],
    ["新しく作成だけが On のミッションのセッション", MISSION, new Map([["onboarding", true]]), true],
    ["両方のトグルが Off のミッションのセッション", MISSION, new Map([["onboarding", false], ["mission_scenarios", false]]), false],
    ["プロジェクトのセッション", { consultation: null }, BOTH, false],
    ["テーマの相談", { consultation: { mission: false } }, BOTH, false],
    ["一覧に無いセッション", undefined, BOTH, false],
  ])("%s", (_, container, flags, expected) => {
    expect(hasScenarioPanel(container, flags)).toBe(expected);
  });
});

describe("会話の見出しの「⋯」", () => {
  it("「設定を進める」を押すと、パネルを開くだけ", () => {
    const { onScenarios, item } = openMenu();
    expect(onScenarios).not.toHaveBeenCalled();
    click(item());
    expect(onScenarios).toHaveBeenCalledTimes(1);
  });

  it("「設定を進める」が Off なら、パネルの名前で出す", () => {
    const { item } = openMenu({ flags: OFF });
    expect([item(), item("シナリオ") !== undefined]).toEqual([undefined, true]);
  });

  it("パネルを出さない会話には出さない", () => {
    expect(openMenu({ opens: false }).item()).toBeUndefined();
  });
});

type SetupOptions = { flags?: ReadonlyMap<string, boolean>; remaining?: number; i18n?: typeof EN };
function openSetup({ flags = ON, remaining = 0, i18n }: SetupOptions = {}) {
  const calls: string[] = [];
  const client = clientOf(calls);
  const progress = { path: "first" as const, steps: [{ id: "session" as const, state: remaining === 0 ? ("done" as const) : ("blocked" as const) }], remaining, joined: [], beginner: false };
  const setup = { progress, active: false, reload: () => {}, installations: [], auths: new Map(), passHome: () => {}, passAccount: () => {}, passRepository: () => {}, start: null, chooseStart: () => {} };
  const { host } = render(
    <FeatureFlagsContext value={flags}>
      <SessionFeedContext value={{ ...NO_FEED, kind: "ready" }}>
        <SetupContext value={setup}>
          <SetupScreen client={client} clients={{ team: client, machine: client, session: client, account: client }} io={IO} frame={{ teams: [] } as never} online />
        </SetupContext>
      </SessionFeedContext>
    </FeatureFlagsContext>,
    i18n,
  );
  // セットアップのページそのものは出ている
  expect(host.querySelector(".nd-setup")).not.toBeNull();
  return { calls, section: () => host.querySelector('[data-part="setup-continue"]') };
}

// 押してからの動きは setup-app.test.tsx が確かめる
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
