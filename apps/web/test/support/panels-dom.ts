import { act } from "react";
import { expect, vi } from "vitest";
import { all, dialog, link, named, on, one, textOf } from "./app-dom.ts";
import { settle } from "./whole-app.tsx";

// パネルの配置で描いたフロントの全体（whole-app.tsx）を、幅を決めて操作する道具。
// jsdom は配置を計算しないので、ペインの順は DOM の並び（Dockview は左から右・上から下に置く）で読む

/** パネルの配置を端末に覚えるキー */
export const KEPT = "nd-panel-layout";

/** 窓の幅を決める。1024 px 以上は 4 つのペイン、640 px 以上は 2 列、それより狭ければ 1 つずつの形になる。vi.unstubAllGlobals と vi.restoreAllMocks で戻す */
export function widen(width = 1280): void {
  vi.stubGlobal("matchMedia", (media: string) => {
    const bound = /(min|max)-width: (\d+)px/.exec(media);
    return { matches: bound !== null && (bound[1] === "min" ? width >= Number(bound[2]) : width <= Number(bound[2])), media, addEventListener: () => {}, removeEventListener: () => {} };
  });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  // 配置は大きさがあるときだけ覚える
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
}

export const url = () => window.location.pathname + window.location.search;
export const at = (path: string) => settle(() => expect(url()).toBe(path));

/** 押し始めから順に送る。Dockview のタブは、押し始めで選ぶ */
export async function press(find: () => HTMLElement, types = ["pointerdown", "mousedown", "click"]): Promise<void> {
  await settle(() => void find());
  await act(async () => {
    for (const type of types) find().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  });
}
export const doublePress = (find: () => HTMLElement) => press(find, ["pointerdown", "mousedown", "click", "dblclick"]);
export const closeTab = (find: () => HTMLElement) => press(() => one(".dv-default-tab-action", find().closest(".dv-tab")!));
export const back = () => act(async () => window.history.back());
export async function keys(key: string, target: EventTarget = window): Promise<void> {
  await act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: key.length === 1, bubbles: true, cancelable: true })));
}
/** 検索・コマンドの箱に入れ、始めの候補を選ぶ */
export async function command(text: string): Promise<void> {
  const box = () => one('[role="combobox"]', dialog());
  await on(box).fill(text);
  await settle(() => expect(textOf(one('[role="option"]', dialog()))).toContain(text));
  await keys("Enter", box());
}

/** アクティビティバーのアイコン */
export const icon = (name: string) => () => named("button", name, one(".nd-activity-bar"));
/** その種類のタブの題。name を渡せば、その題のもの */
export const kindTab = (kind: string, name?: string) => () => (name === undefined ? one(`.nd-panels [data-layout-tab="${kind}"]`) : named(`.nd-panels [data-layout-tab="${kind}"]`, name));
export const isActive = (find: () => HTMLElement) => find().closest(".dv-tab")!.classList.contains("dv-active-tab");
/** その種類のパネルの描き先の中身。前に出ているものだけが文書にある */
export const inPanel = (kind: string, selector = "*") => all(`.nd-panels [data-panel-host="${kind}"] ${selector}`);
export const talks = (text: string) => settle(() => expect(all("main .nd-chat-flow").map(textOf).join()).toContain(text));

/** アカウントのメニューから、設定のパネルを開く */
export async function openSettings(): Promise<void> {
  await press(() => one(".nd-activity-bar .nd-account > button"), ["click"]);
  await press(() => link(/^設定/, one(".nd-account")), ["click"]);
  await at("/me");
  await settle(() => void one('.nd-panels [data-panel-host="settings"] .nd-settings'));
}

const viewOf = (tab: () => HTMLElement) => tab().closest<HTMLElement>(".dv-groupview")!;
/** 見えているペインごとの、タブの種類の並び */
export const panes = () => all(".nd-panels .dv-groupview").filter((view) => view.closest(".dv-view:not(.visible)") === null).map((view) => all("[data-layout-tab]", view).map((tab) => tab.dataset["layoutTab"]));
export const panesAre = (...kinds: string[][]) => settle(() => expect(panes()).toEqual(kinds));

/** tab のあるペインの「⋯」を開く。返すのは、出た項目の印 */
export async function openMenu(tab: () => HTMLElement): Promise<string[]> {
  await press(() => one(".nd-layout-menu > .nd-menu-button", viewOf(tab)), ["click"]);
  await settle(() => void one(".nd-layout-menu [data-control]", viewOf(tab)));
  return all(".nd-layout-menu [data-control]", viewOf(tab)).map((item) => item.dataset["control"]!);
}
/** tab を選び、そのペインの「⋯」の項目を押す */
export async function choose(tab: () => HTMLElement, control: string): Promise<void> {
  await press(tab);
  await settle(() => expect(isActive(tab)).toBe(true));
  await openMenu(tab);
  await press(() => one(`.nd-layout-menu [data-control="${control}"]`, viewOf(tab)), ["click"]);
}
/** 「⋯」に出る、その種類の今の出現場所 */
export async function homeText(tab: () => HTMLElement): Promise<string> {
  await openMenu(tab);
  const text = textOf(one('[data-part="panel-home"]', viewOf(tab)));
  await press(() => one(".nd-layout-menu > .nd-menu-button", viewOf(tab)), ["click"]);
  return text;
}
/** 端末に覚えた、種類ごとの出現場所 */
export const homes = () => (JSON.parse(localStorage.getItem(KEPT) ?? "{}") as { homes?: object }).homes ?? {};
