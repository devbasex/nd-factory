import { describe, expect, it, afterEach } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { ListRow } from "../src/app/operations.ts";
import { rememberServiceVersion } from "../src/app/service-version.ts";
import { attentionCounts, attentionOf, SettingsPlaceContext, type Attention } from "../src/screens/settings/attention.ts";
import { type SettingsItem, SettingsFrame } from "../src/screens/settings/settings-frame.tsx";
import { click, render, typeInto, unmountAll } from "./support/render.tsx";

// 設定の 4 区分の枠（#621・#752）。要対応の数え方・タブの件数・次に必要な対応・項目の行

type Machine = ListRow<"machines.list">;
const machine = (over: Partial<Machine> = {}) =>
  ({ machine_id: "mch_a", name: "acme-pc", state: "online", runtime_outdated: false, paused: false, last_heartbeat_at: null, ...over }) as Machine;

afterEach(unmountAll);

describe("要対応の数え方", () => {
  it("チームが無い・マシンが無い・送信の止まったマシンを数え、読めていない値からは数えない", () => {
    expect(attentionOf({ teams: null, machines: null })).toEqual([]);
    expect(attentionOf({ teams: [{ team_id: "team_a" }], machines: [machine()] })).toEqual([]);
    const list = attentionOf({ teams: [], machines: [] });
    expect(list.map((a) => [a.tab, a.item])).toEqual([
      ["team", "create"],
      ["machines", "register"],
    ]);
    const machines = attentionOf({ teams: [{ team_id: "team_a" }], machines: [machine({ state: "suspended" }), machine({ machine_id: "mch_b", runtime_outdated: true }), machine({ machine_id: "mch_c" })] });
    expect(machines.map((a) => a.machineId)).toEqual(["mch_a", "mch_b"]);
    const failed = { phase: "failed", version: "0.5.0", problem: "rolled_back", started_at: "2026-01-02T00:00:00.000Z", at: "2026-01-02T00:00:00.000Z" };
    const updateOf = (available: string | null) => machine({ runtime_update: { available_version: available, supported: true, auto: true, state: failed } as Machine["runtime_update"] });
    expect(attentionOf({ teams: [{ team_id: "team_a" }], machines: [updateOf("0.5.0")] }).map((a) => a.item)).toEqual(["environment"]);
    expect(attentionOf({ teams: [{ team_id: "team_a" }], machines: [updateOf(null)] })).toEqual([]);
    expect(attentionCounts([...list, ...machines])).toEqual({ me: 0, machines: 3, projects: 0, team: 1, ndf: 0, saas: 0 });
  });
});

describe("設定の枠", () => {
  const ITEMS: SettingsItem[] = [
    { id: "profile", title: "settings.me.profile", state: "done", value: "acme", body: <p>プロフィールの中身</p> },
    { id: "notifications", title: "settings.me.notifications", state: "unset", value: null, body: <p>通知の中身</p> },
  ];
  const draw = (attention: readonly Attention[], items: readonly SettingsItem[] = ITEMS, at = "/me") =>
    render(
      <SettingsPlaceContext value={{ attention, teamId: "team_a" }}>
        <SettingsFrame tab="me" items={items} />
      </SettingsPlaceContext>,
      {},
      at,
    ).host;
  const count = (host: HTMLElement, tab: string) => host.querySelector(`[data-count="${tab}"]`)?.textContent ?? null;

  it("区分のタブに要対応の件数を出し、0 件の区分には出さない", () => {
    const host = draw(attentionOf({ teams: [], machines: [machine({ state: "suspended" }), machine({ machine_id: "mch_b", state: "suspended" })] }));
    expect([...host.querySelectorAll("[data-tab]")].map((a) => [a.getAttribute("data-tab"), a.getAttribute("href")])).toEqual([
      ["me", "/me"],
      ["machines", "/me/machines"],
      ["projects", "/projects"],
      ["team", "/t/team_a"],
      ["ndf", "/me/ndf-settings"],
    ]);
    expect(count(host, "me")).toBeNull();
    expect(count(host, "machines")).toBe("2");
    expect(count(host, "team")).toBe("1");
    expect(host.querySelector('[data-tab="machines"]')!.textContent).toContain("要対応 2 件");
  });

  it("トグル connectors が On と分かるまで、「コネクタ」の項目を出さない", () => {
    const items: SettingsItem[] = [...ITEMS, { id: "connectors", title: "settings.me.profile", state: "unset", value: null, body: <p>コネクタの中身</p> }];
    const shown = (flags: ReadonlyMap<string, boolean>) => {
      const { host } = render(
        <FeatureFlagsContext value={flags}>
          <SettingsFrame tab="me" items={items} />
        </FeatureFlagsContext>,
      );
      return [...host.querySelectorAll("[data-item]")].map((item) => item.getAttribute("data-item"));
    };
    expect(shown(new Map())).toEqual(["profile", "notifications"]);
    expect(shown(new Map([["connectors", false]]))).toEqual(["profile", "notifications"]);
    expect(shown(new Map([["connectors", true]]))).toEqual(["profile", "notifications", "connectors"]);
  });

  it("続いて並ぶ同じまとまりの項目を見出しの下に入れ、1 つだけなら見出しを出さず、増えても中身を作り直さない", () => {
    const group = "settings.team.external" as const;
    const body = (name: string) => <input aria-label={name} />;
    const items: SettingsItem[] = [ITEMS[0]!, { id: "connectors", title: "settings.team.connectors", state: null, value: null, group, body: body("a") }, { id: "secrets", title: "settings.secrets.title", state: null, value: null, group, body: body("b") }, ITEMS[1]!];
    const view = (isOn: boolean) => (
      <FeatureFlagsContext value={new Map([["connectors", isOn]])}>
        <SettingsFrame tab="team" items={items} />
      </FeatureFlagsContext>
    );
    const { host, rerender } = render(view(false));
    const shown = () => [...host.querySelectorAll('[data-part="item-group"]')].map((one) => [one.querySelector("h2")?.textContent ?? null, ...[...one.querySelectorAll("[data-item]")].map((item) => item.getAttribute("data-item"))]);
    expect(shown()).toEqual([[null, "secrets"]]);
    const input = host.querySelector('[aria-label="b"]');
    rerender(view(true));
    expect(shown()).toEqual([["外部サービス", "connectors", "secrets"]]);
    expect(host.querySelector('[aria-label="b"]')).toBe(input);
  });

  it("探す欄に書くと、当たる項目を区分をまたいで出し、出していた項目は隠すだけで残す。当たらなければその文を出す", () => {
    const host = draw([]);
    const find = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    const found = () => [...host.querySelectorAll('[data-part="settings-found"] a')].map((a) => [a.textContent, a.getAttribute("href")]);
    typeInto(find, "通知");
    expect(found()).toEqual([["通知アカウント", "/me?item=notifications"]]);
    expect(host.querySelector('[data-item="profile"]')!.closest("[hidden]")).not.toBeNull();
    typeInto(find, "メンバー");
    expect(found()).toEqual([["メンバーと招待チーム", "/t/team_a?item=members"]]);
    typeInto(find, "当たらない語");
    expect([found(), host.querySelector('[data-part="settings-found"]')!.textContent]).toEqual([[], "当てはまる設定はありません"]);
    typeInto(find, "");
    expect([host.querySelector('[data-part="settings-found"]'), host.querySelector('[data-item="profile"]')!.closest("[hidden]")]).toEqual([null, null]);
  });

  it("探して同じ区分の項目を選ぶ URL は、選んでいるマシンを保ち、区分を押すと探す欄を空に戻す", () => {
    const host = draw([], ITEMS, "/me?machine=mch_a");
    const find = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    typeInto(find, "acme");
    expect(host.querySelector('[data-part="settings-found"] a')!.getAttribute("href")).toBe("/me?machine=mch_a&item=profile");
    click(host.querySelector('[data-tab="me"]'));
    expect([find.value, host.querySelector('[data-part="settings-found"]')]).toEqual(["", null]);
  });

  it("チームが無ければ、チームの区分はチームの作成へ移り、探しても当たらない。今いる区分だけに印を付ける", () => {
    const { host } = render(
      <SettingsPlaceContext value={{ attention: [], teamId: null }}>
        <SettingsFrame tab="me" items={ITEMS} />
      </SettingsPlaceContext>,
      {},
      "/me",
    );
    expect(host.querySelector('[data-tab="team"]')!.getAttribute("href")).toBe("/me?item=teams");
    expect([...host.querySelectorAll('.nd-settings-tabs [aria-current="page"]')].map((a) => a.getAttribute("data-tab"))).toEqual(["me"]);
    typeInto(host.querySelector<HTMLInputElement>('input[type="search"]')!, "メンバー");
    expect(host.querySelectorAll('[data-part="settings-found"] a')).toHaveLength(0);
  });

  it("探した文が、行に出す文だけに当たる項目は、名前に当たる項目より後に出す", () => {
    const host = draw([], [{ id: "profile", title: "settings.me.profile", state: "done", value: "通知の宛名", body: null }, ITEMS[1]!]);
    typeInto(host.querySelector<HTMLInputElement>('input[type="search"]')!, "通知");
    expect([...host.querySelectorAll('[data-part="settings-found"] a')].map((a) => a.getAttribute("href"))).toEqual(["/me?item=notifications", "/me?item=profile"]);
  });

  it("この区分に要対応が無ければ、ほかの区分の要対応を次の対応に出し、その項目へ移る", () => {
    const host = draw(attentionOf({ teams: [{ team_id: "team_a" }], machines: [machine({ state: "suspended" })] }));
    const next = host.querySelector('[data-part="next"]')!;
    expect(next.querySelector("a")!.getAttribute("href")).toBe("/me/machines?item=environment&machine=mch_a");
  });

  describe("いちばん下のバージョン（#3071）", () => {
    afterEach(() => rememberServiceVersion(undefined));
    const machines = [
      { machine_id: "mch_a", name: "acme-pc", runtime_version: "2027.105.903" },
      { machine_id: "mch_b", name: "acme-mac", runtime_version: null },
    ];
    const drawParts = () =>
      render(
        <SettingsPlaceContext value={{ attention: [], teamId: "team_a", machines }}>
          <SettingsFrame tab="me" items={ITEMS} />
        </SettingsPlaceContext>,
      ).host;
    const rows = (host: HTMLElement) => [...host.querySelectorAll('[data-part="part-versions"] dl > div')].map((row) => [row.querySelector("dt")!.textContent, row.querySelector("dd")!.textContent]);

    it("見せる番号は nd-factory の 1 つで、部品の番号は閉じた「部品のバージョン」の中にだけ出す", () => {
      rememberServiceVersion("2026.12.16-2230+0123456789ab");
      const host = drawParts();
      expect(host.querySelector('[data-part="service-version"]')!.textContent).toBe("nd-factory 2026.12.16-2230");
      const parts = host.querySelector<HTMLDetailsElement>('[data-part="part-versions"]')!;
      expect([parts.open, parts.querySelector("summary")!.textContent]).toEqual([false, "部品のバージョン"]);
      expect(rows(host)).toEqual([
        ["フロントと API", "コミット 0123456789ab"],
        ["nd ランタイム（acme-pc）", "2027.01.05-0903"],
      ]);
      parts.remove();
      expect(host.textContent).not.toMatch(/0123456789ab|2027\.01\.05/);
    });

    it("番号の無い config.json で起動したら、分かる部品の番号だけを出す", () => {
      const host = drawParts();
      expect(host.querySelector('[data-part="service-version"]')).toBeNull();
      expect(rows(host)).toEqual([["nd ランタイム（acme-pc）", "2027.01.05-0903"]]);
    });

    it("分かる番号が 1 つも無ければ、欄を出さない", () => {
      expect(draw([]).querySelector('[data-part="part-versions"]')).toBeNull();
    });
  });

  it("要対応が無ければ、その旨を出す", () => {
    const host = draw([]);
    expect(host.querySelector('[data-part="next"]')!.textContent).toBe("対応が必要な設定はありません");
  });

  it("項目の行に状態と今の値を出し、押すとその場で開く。?item= の項目は開いて出す", () => {
    const host = draw([], [...ITEMS, { id: "teams", title: "settings.me.teams", state: "action", value: "0", body: <p>所属チームの中身</p> }], "/me?item=notifications");
    const row = (id: string) => host.querySelector<HTMLElement>(`[data-item="${id}"]`)!;
    expect(row("profile").getAttribute("data-item-state")).toBe("done");
    expect(row("profile").querySelector('[data-part="item-state"]')!.textContent).toBe("設定済み");
    expect(row("notifications").querySelector('[data-part="item-state"]')!.textContent).toBe("未設定");
    expect(row("profile").querySelector<HTMLElement>(".nd-settings-body")!.hidden).toBe(true);
    expect(row("notifications").querySelector<HTMLElement>(".nd-settings-body")!.hidden).toBe(false);
    click(row("profile").querySelector("button"));
    expect(row("profile").querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(row("notifications").querySelector<HTMLElement>(".nd-settings-body")!.hidden).toBe(true);
    // この区分の要対応の項目を、次の対応で開く
    click(host.querySelector('[data-part="next"] button'));
    expect(row("teams").querySelector<HTMLElement>(".nd-settings-body")!.hidden).toBe(false);
  });
});
