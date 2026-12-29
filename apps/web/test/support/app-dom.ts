import { act } from "react";
import { expect } from "vitest";
import type { ActionTarget } from "../../e2e/support/action-tasks.ts";
import { typeInto } from "./render.tsx";
import { settle } from "./whole-app.tsx";

// フロントの全体を描いたテスト（whole-app.tsx）の、要素の探し方と操作。どれも document の全体か、渡した所の中から探す

type Name = string | RegExp;

/** hidden の中のほかの、当たる要素 */
export const all = (selector: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLElement>(selector)].filter((e) => e.closest("[hidden]") === null);
export const one = (selector: string, within: ParentNode = document): HTMLElement => {
  const found = all(selector, within)[0];
  if (found === undefined) throw new Error(`無い: ${selector}`);
  return found;
};
export const textOf = (e: Element | null | undefined) => (e?.textContent ?? "").replaceAll(/\s+/g, " ").trim();

/** 読み上げの名前。aria-labelledby・aria-label・欄の label・中の文字の順に見る */
export function nameOf(e: HTMLElement): string {
  const by = e.getAttribute("aria-labelledby");
  if (by !== null) return by.split(/\s+/).map((id) => textOf(document.getElementById(id))).join(" ");
  const label = e.getAttribute("aria-label");
  if (label !== null) return label;
  const labels = (e as HTMLInputElement).labels;
  return labels !== undefined && labels !== null && labels.length > 0 ? textOf(labels[0]) : textOf(e);
}

export function named(selector: string, name: Name, within: ParentNode = document): HTMLElement {
  const found = all(selector, within).find((e) => (typeof name === "string" ? nameOf(e) === name : name.test(nameOf(e))));
  if (found === undefined) throw new Error(`無い: ${selector} ${String(name)}。あるもの: ${all(selector, within).map(nameOf).join("・")}`);
  return found;
}

export const button = (name: Name, within?: ParentNode) => named("button", name, within);
export const link = (name: Name, within?: ParentNode) => named("a[href]", name, within);
export const field = (name: Name, within?: ParentNode) => named("input, textarea, select", name, within);
export const dialog = () => one('dialog[open], [role="dialog"]');
export const noDialog = () => expect(all('dialog[open], [role="dialog"]')).toEqual([]);

/** 出て押せるようになるまで待ってから操作する相手 */
export function on(find: () => HTMLElement): ActionTarget {
  const ready = async () => {
    await settle(() => expect(find().matches(":disabled")).toBe(false));
    return find();
  };
  return {
    click: async () => {
      const target = await ready();
      await act(async () => target.click());
    },
    fill: async (text) => typeInto(await ready(), text),
    selectOption: async (value) => {
      const target = (await ready()) as HTMLSelectElement;
      await act(async () => {
        target.value = value;
        target.dispatchEvent(new Event("change", { bubbles: true }));
      });
    },
    waitFor: () => settle(() => void find()),
  };
}
