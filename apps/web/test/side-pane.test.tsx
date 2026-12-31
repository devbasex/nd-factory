// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "../src/screens/frame/account-menu.tsx";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { ActivityBar } from "../src/screens/frame/activity-bar.tsx";
import { createPanelDock, PanelDockContext } from "../src/screens/frame/panel-dock.ts";
import { useSidePane } from "../src/screens/frame/side-pane.ts";
import { NO_FEED, type SessionFeed } from "../src/screens/local/session-feed.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// アクティビティバーと、サイドバーの開閉・幅・選んだ中身（docs/nd-factory/panel-layout.md の「アクティビティバーとサイドバー」）。ドラッグと並べ方は e2e/side-pane.spec.ts と e2e/activity-bar.spec.ts が見る

afterEach(() => {
  unmountAll();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function Pane({ feed = NO_FEED }: { feed?: SessionFeed }) {
  const pane = useSidePane();
  return (
    <>
      <ActivityBar side={pane} account={(stop) => <AccountMenu name="acme" teams={[]} attention={[]} signout={<button type="button">サインアウト</button>} stop={stop} />} feed={feed} teamId={null} owned={[]} />
      <div className="nd-side" id="side">
        <button type="button" data-inside="" onClick={() => pane.setWidth(320)} />
      </div>
      <p>{`${pane.open} ${pane.width} ${pane.kind}`}</p>
    </>
  );
}
const icon = (host: HTMLElement, id: string) => host.querySelector<HTMLButtonElement>(`[data-activity-item="${id}"]`)!;
const shown = (host: HTMLElement) => host.querySelector("p")!.textContent;
const pressed = (host: HTMLElement) => [...host.querySelectorAll('[aria-pressed="true"]')].map((e) => e.getAttribute("aria-label"));
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { key: "b", bubbles: true, cancelable: true, ...init });
  act(() => void window.dispatchEvent(event));
  return event.defaultPrevented;
};

describe("アクティビティバー", () => {
  it("アイコンで中身を替え、今の中身のアイコンで畳み、描き直しの後も中身・開閉・幅を保つ", () => {
    const { host } = render(<Pane />);
    click(host.querySelector("[data-inside]"));
    click(icon(host, "workspace"));
    expect([shown(host), pressed(host)]).toEqual(["true 320 workspace", ["リポジトリ"]]);
    click(icon(host, "workspace"));
    expect([shown(host), pressed(host)]).toEqual(["false 320 workspace", []]);
    unmountAll();
    const again = render(<Pane />).host;
    expect(shown(again)).toBe("false 320 workspace");
    click(icon(again, "search"));
    expect(shown(again)).toBe("true 320 search");
  });

  it("名前を変える前に覚えた値（kind が workspace）を読むと、同じ中身・開閉・幅で開き、アイコンの名前だけが「リポジトリ」になる（#2821）", () => {
    window.localStorage.setItem("nd-panel-layout", JSON.stringify({ version: 5, side: { open: true, width: 320, kind: "workspace" } }));
    const { host } = render(<Pane />);
    expect([shown(host), pressed(host)]).toEqual(["true 320 workspace", ["リポジトリ"]]);
  });

  it("タブキーで止まるアイコンは 1 つだけで、上下の矢印・Home・End で移る", () => {
    const { host } = render(<Pane />);
    const stops = () => [...host.querySelectorAll('[role="toolbar"] [tabindex="0"]')].map((e) => e.getAttribute("data-activity-item"));
    const key = (name: string) => act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));
    expect(stops()).toEqual(["session"]);
    act(() => icon(host, "session").focus());
    const visited = ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "End", "ArrowDown", "ArrowUp", "Home"].map((name) => (key(name), stops()));
    expect(visited).toEqual([["approvals"], ["workspace"], ["search"], ["documents"], ["new"], ["account"], ["session"], ["account"], ["session"]]);
    expect(document.activeElement).toBe(icon(host, "session"));
  });

  it("「ステータス」のアイコンに止まっている間にトグルが Off になると、今の中身のアイコンがタブキーで止まる所になる", () => {
    const node = (on: boolean) => (
      <FeatureFlagsContext value={new Map([["status_panel", on]])}>
        <Pane />
      </FeatureFlagsContext>
    );
    const { host, rerender } = render(node(true));
    const stops = () => [...host.querySelectorAll('[role="toolbar"] [tabindex="0"]')].map((e) => e.getAttribute("data-activity-item"));
    act(() => icon(host, "status").focus());
    expect(stops()).toEqual(["status"]);
    rerender(node(false));
    expect(stops()).toEqual(["session"]);
  });

  it("人のマークから開いたメニューの中で押した矢印では、列のアイコンへ移らない", () => {
    const { host } = render(<Pane />);
    click(icon(host, "account"));
    const signout = [...host.querySelectorAll("button")].find((e) => e.textContent === "サインアウト")!;
    act(() => signout.focus());
    act(() => void signout.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(document.activeElement).toBe(signout);
  });

  it("承認待ちのアイコンに待つ件数を出し、読み上げでも伝える。0 件と、読めていない間は出さない", () => {
    const shownFor = (count: number | null) => {
      const bell = count === null ? null : (Array.from({ length: count }, () => ({ about: { type: "approval", sameKey: null } })) as unknown as SessionFeed["bell"]);
      const { host } = render(<Pane feed={{ ...NO_FEED, bell }} />);
      const button = icon(host, "approvals");
      const note = button.getAttribute("aria-describedby");
      const texts = [button.querySelector("[data-count]")?.textContent ?? null, note === null ? null : document.getElementById(note)!.textContent];
      unmountAll();
      return texts;
    };
    expect(shownFor(null)).toEqual([null, null]);
    expect(shownFor(0)).toEqual([null, null]);
    expect(shownFor(99)).toEqual(["99", "承認待ち・問い合わせ 回答や対処を待っているもの 99 件"]);
    expect(shownFor(100)[0]).toBe("99+");
  });

  it("要対応のセッションがある間だけ、セッションのアイコンに点を出し、読み上げでも伝える。ほかの中身でも、畳んでも残る", () => {
    const feedOf = (...states: string[]) => ({ ...NO_FEED, rows: states.map((state) => ({ state })) }) as unknown as SessionFeed;
    const { host } = render(<Pane feed={feedOf("idle", "attention")} />);
    const dots = () => [...host.querySelectorAll(".nd-activity-dot")].map((e) => e.closest("[data-activity-item]")!.getAttribute("data-activity-item"));
    const note = () => document.getElementById(icon(host, "session").getAttribute("aria-describedby")!)!.textContent;
    expect([dots(), note()]).toEqual([["session"], "セッション（Ctrl B で開閉） 要対応のセッションがあります"]);
    click(icon(host, "workspace"));
    expect([dots(), note()]).toEqual([["session"], "セッション 要対応のセッションがあります"]);
    click(icon(host, "workspace"));
    expect([shown(host), dots()]).toEqual(["false 270 workspace", ["session"]]);
    unmountAll();
    const quiet = render(<Pane feed={feedOf("idle", "running")} />).host;
    expect(quiet.querySelector(".nd-activity-dot")).toBeNull();
    expect(icon(quiet, "session").hasAttribute("aria-describedby")).toBe(false);
  });

  it("どのアイコンにも名前とツールチップがあり、今の中身だけに開閉のキーを添える", () => {
    const { host } = render(<Pane />);
    const names = [...host.querySelectorAll('[role="toolbar"] > button')].map((e) => [e.getAttribute("aria-label"), e.getAttribute("title")]);
    expect(names).toEqual([
      ["セッション", "セッション（Ctrl B で開閉）"],
      ["承認待ち・問い合わせ", "承認待ち・問い合わせ"],
      ["リポジトリ", "リポジトリ"],
      ["検索", "検索"],
      ["文書", "文書"],
      ["新しいセッション", "新しいセッション"],
    ]);
  });

  it("最大化したペインの後ろに隠れていれば、今の中身のアイコンは畳まずにサイドバーを見せ、もう一度押すと畳む", () => {
    let hidden = true;
    const dock = { ...createPanelDock(), revealSide: () => hidden && !(hidden = false) };
    const { host } = render(
      <PanelDockContext value={dock}>
        <Pane />
      </PanelDockContext>,
    );
    click(icon(host, "session"));
    expect([shown(host), hidden]).toEqual(["true 270 session", false]);
    click(icon(host, "session"));
    expect(shown(host)).toBe("false 270 session");
  });

  it("端末に読み書きできなくても、既定の幅で開き、開いている間は操作が効く", () => {
    for (const method of ["getItem", "setItem"] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error("使えない");
      });
    }
    const { host } = render(<Pane />);
    expect(shown(host)).toBe("true 270 session");
    click(host.querySelector("[data-inside]"));
    click(icon(host, "session"));
    expect(shown(host)).toBe("false 320 session");
  });

  it("Ctrl B で開閉し、畳むときはサイドバーの中のフォーカスをアイコンへ移す。macOS では ⌘B だけを取る", () => {
    const { host } = render(<Pane />);
    act(() => host.querySelector<HTMLElement>("[data-inside]")!.focus());
    expect(press({ metaKey: true })).toBe(false);
    expect(press({ ctrlKey: true })).toBe(true);
    expect([shown(host), document.activeElement === icon(host, "session")]).toEqual(["false 270 session", true]);
    unmountAll();
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const mac = render(<Pane />).host;
    expect([press({ ctrlKey: true }), shown(mac)]).toEqual([false, "false 270 session"]);
    expect([press({ metaKey: true }), shown(mac)]).toEqual([true, "true 270 session"]);
  });
});
