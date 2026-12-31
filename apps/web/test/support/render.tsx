import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type InitialEntry, MemoryRouter } from "react-router";
import { createI18n, I18nContext, type I18n } from "../../src/i18n/context.ts";

// 部品のテストの共通の準備。ルーターと翻訳の文脈の中に描き、後始末を unmountAll にまとめる

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: { root: Root; host: HTMLElement }[] = [];

export const NOW = Date.parse("2026-01-03T00:00:00.000Z");

// at はルーターの最初の場所（クエリパラメータを読むページのテストが渡す）
export function render(node: ReactNode, i18n: Partial<I18n> = {}, at: InitialEntry = "/") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push({ root, host });
  const value = { ...createI18n("ja", "UTC", () => NOW), ...i18n };
  const draw = (next: ReactNode) =>
    act(() => {
      root.render(
        <I18nContext value={value}>
          <MemoryRouter initialEntries={[at]}>{next}</MemoryRouter>
        </I18nContext>,
      );
    });
  draw(node);
  return { host, rerender: draw };
}

export function click(element: Element | null | undefined): void {
  if (!element) throw new Error("押す要素が無い");
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

export function buttonNamed(host: HTMLElement, name: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(name));
}

// React が見る input の出来事で、欄の値を書き換える
export function typeInto(field: Element | null | undefined, value: string): void {
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) throw new Error("書く欄が無い");
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/**
 * 読み出しと描き直しを進めながら、`check` が通るまで待つ。既定では 2 秒で諦める。
 * たいていは初めの数回で通るので、そこまでは時間を空けない。計算（crypto.subtle）の終わりなどを待つ間は、空回りさせずに譲る
 */
export async function until(check: () => void, timeout = 2_000): Promise<void> {
  const deadline = performance.now() + timeout;
  for (let turn = 0; ; turn += 1) {
    await act(async () => new Promise((resolve) => void (turn < 4 ? setImmediate(resolve) : setTimeout(resolve, 1))));
    try {
      return check();
    } catch (error) {
      if (performance.now() > deadline) throw error;
    }
  }
}

export function unmountAll(): void {
  // 取り出すのも act の中で行う。時間切れのテストの続きが呼んだときは act が止め、今のテストの描画を消さない
  let closed: typeof roots = [];
  act(() => {
    closed = roots.splice(0);
    for (const { root } of closed) root.unmount();
  });
  for (const { host } of closed) host.remove();
}
