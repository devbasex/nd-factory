import "fake-indexeddb/auto";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { Diagram } from "../src/screens/documents/diagram.tsx";
import type { DiagramRenderer } from "../src/screens/documents/diagram-frame.ts";
import { ThemePicker, ThemeProvider } from "../src/screens/frame/theme-choice.tsx";
import { schemeOf, showTheme, shownTheme, THEME_KEY } from "../src/ui/color-theme.ts";
import { themeBootCode } from "../scripts/theme-boot-plugin.ts";
import { NOW, render, unmountAll } from "./support/render.tsx";
import { settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// 配色テーマ（#1586）。出すテーマは <html data-theme> が持ち、端末に控え、アカウントの設定へ保存する

type Row = Record<string, unknown>;
const SELF = (usersGetDoc as { normal: { item: Row }[] }).normal[0]!.item;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const root = document.documentElement;

beforeEach(() => {
  installLocks();
  localStorage.clear();
  root.removeAttribute("data-theme");
});
afterEach(unmountAll);

describe("配色テーマの口", () => {
  it("選んだテーマを <html> に付けて端末に控え、標準は属性を外す", () => {
    showTheme("monokai");
    expect(root.getAttribute("data-theme")).toBe("monokai");
    expect(localStorage.getItem(THEME_KEY)).toBe("monokai");
    expect(shownTheme()).toBe("monokai");
    showTheme("standard");
    expect(root.hasAttribute("data-theme")).toBe(false);
    expect(localStorage.getItem(THEME_KEY)).toBe("standard");
  });

  it("出しているテーマは <html> の属性から読み、知らない値は標準", () => {
    expect(shownTheme()).toBe("standard");
    root.setAttribute("data-theme", "neon");
    expect(shownTheme()).toBe("standard");
  });

  it("明暗は選んだテーマが決め、標準だけが OS の明暗に従う", () => {
    expect(schemeOf("standard", true)).toBe("dark");
    expect(schemeOf("standard", false)).toBe("light");
    expect(schemeOf("solarized-dark", false)).toBe("dark");
    expect(schemeOf("quiet-light", true)).toBe("light");
  });
});

describe("開いた直後のスクリプト（theme-boot.ts）", () => {
  const boot = async () => new Function(await themeBootCode())() as void;

  it("端末に控えたテーマを、フロントの束ねを読む前に <html> に付ける", async () => {
    localStorage.setItem(THEME_KEY, "solarized-light");
    await boot();
    expect(root.getAttribute("data-theme")).toBe("solarized-light");
  });

  it("控えが無いか標準なら属性を付けず、形の外れた値も付けない", async () => {
    await boot();
    expect(root.hasAttribute("data-theme")).toBe(false);
    for (const value of ["standard", 'x"] body {', "Monokai"]) {
      localStorage.setItem(THEME_KEY, value);
      await boot();
      expect(root.hasAttribute("data-theme")).toBe(false);
    }
  });

  it("書き出しも import も持たない（<script> でそのまま動く）", async () => {
    expect(await themeBootCode()).not.toMatch(/^\s*(export|import)\b/m);
  });
});

const reply = (result: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [result] as never }, retryAfter: null, date: null, owner: SESSION });

const device = {
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  deny: async () => "held",
  readSnapshot: async () => ({ kind: "none" }),
  pendingOf: async () => null,
  watch: () => () => {},
  records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
  subscribe: () => () => {},
} as unknown as ScreenDevice;

const ioOf = (online = true): ScreenIo => ({
  online: () => online,
  readTime: async () => null,
  device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

function clientOf(update: (item: Row) => unknown = () => ({ ok: true, item: { version: 2 } })) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return reply(name === "users.get" ? { ok: true, item: SELF } : update(items[0]!));
    },
  } as unknown as RouteClient<"R14">;
  return { client, calls };
}

function choose(host: HTMLElement, value: string, place = 0): void {
  const select = host.querySelectorAll<HTMLSelectElement>('[data-part="color-theme"] select')[place]!;
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("配色テーマの欄と保存", () => {
  it("欄は名前で読め、今のテーマを選んだ値として出し、標準と 6 つのテーマを並べる", () => {
    showTheme("dark-modern");
    const { host } = render(<ThemePicker />);
    const select = host.querySelector<HTMLSelectElement>("select")!;
    expect(host.querySelector(`label[for="${select.id}"]`)?.textContent).toBe("配色テーマ");
    expect(select.value).toBe("dark-modern");
    expect([...select.options].map((option) => option.value)).toEqual(["standard", "light-modern", "quiet-light", "solarized-light", "dark-modern", "monokai", "solarized-dark"]);
  });

  it("選んだらすぐ出し、ほかの欄は読み直した値のまま、選んだテーマを読んだ版で保存する", async () => {
    const { client, calls } = clientOf();
    const { host } = render(
      <ThemeProvider client={client} io={ioOf()}>
        <ThemePicker />
      </ThemeProvider>,
    );
    choose(host, "monokai");
    expect(root.getAttribute("data-theme")).toBe("monokai");
    await settle();
    const update = calls.find((call) => call.name === "users.update")!.item;
    expect(update).toMatchObject({ display_name: SELF["display_name"], locale: SELF["locale"], conversation_language: SELF["conversation_language"], time_zone: SELF["time_zone"], color_theme: "monokai", version: SELF["version"] });
    expect(host.querySelector('[role="status"]')?.textContent).toBe("配色テーマを保存しました");
    expect(localStorage.getItem(THEME_KEY)).toBe("monokai");
  });

  it("設定とアカウントのメニューの 2 つの欄は、どちらで選んでも同じ値になる", async () => {
    const { client } = clientOf();
    const { host } = render(
      <ThemeProvider client={client} io={ioOf()}>
        <ThemePicker />
        <ThemePicker />
      </ThemeProvider>,
    );
    const values = () => [...host.querySelectorAll("select")].map((select) => select.value);
    choose(host, "monokai");
    await settle();
    expect(values()).toEqual(["monokai", "monokai"]);
    choose(host, "quiet-light", 1);
    await settle();
    expect(values()).toEqual(["quiet-light", "quiet-light"]);
  });

  it("保存を断られたら、前のテーマ（起動がアカウントの設定から出したテーマ）へ戻して理由を出す", async () => {
    const { client } = clientOf(() => ({ ok: false, status: 409, reason: "version_mismatch" }));
    const { host } = render(
      <ThemeProvider client={client} io={ioOf()}>
        <ThemePicker />
      </ThemeProvider>,
    );
    // 起動はアカウントの設定のテーマを、保存の口を置いた後に出す
    await act(async () => showTheme("quiet-light"));
    choose(host, "solarized-dark");
    expect(root.getAttribute("data-theme")).toBe("solarized-dark");
    await settle();
    expect(root.getAttribute("data-theme")).toBe("quiet-light");
    expect(localStorage.getItem(THEME_KEY)).toBe("quiet-light");
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/^配色テーマを保存できなかったので、前の配色テーマに戻しました。.+/);
    expect(host.querySelector("select")!.value).toBe("quiet-light");
  });

  it("つながっていなければ送らずに戻し、オンラインで使えることを出す", async () => {
    const { client, calls } = clientOf();
    const { host } = render(
      <ThemeProvider client={client} io={ioOf(false)}>
        <ThemePicker />
      </ThemeProvider>,
    );
    choose(host, "monokai");
    await settle();
    expect(calls).toEqual([]);
    expect(root.hasAttribute("data-theme")).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("オンラインになると使えます");
  });
});

describe("mermaid の図", () => {
  // OS は、jsdom に matchMedia が無いのでライトとして扱う
  it("OS がライトでも、ダークのテーマではダークで描き、テーマをライトに替えると描き直す", async () => {
    const drawn: boolean[] = [];
    const renderer: DiagramRenderer = { render: async (_source, dark) => (drawn.push(dark), { kind: "drawn", svg: "<svg/>", width: 1, height: 1 }), dispose: () => {} };
    showTheme("monokai");
    render(<Diagram source="flowchart LR" renderer={renderer} />);
    await settle();
    expect(drawn).toEqual([true]);
    await act(async () => showTheme("quiet-light"));
    await settle();
    expect(drawn).toEqual([true, false]);
  });
});
