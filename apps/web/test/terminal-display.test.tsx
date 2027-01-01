import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import { Terminal } from "@xterm/xterm";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalDisplay } from "../src/screens/local/terminal-display.tsx";
import type { TerminalView } from "../src/screens/local/terminal-tabs.ts";
import { showTheme } from "../src/ui/color-theme.ts";
import { buttonNamed, click, render, unmountAll, until } from "./support/render.tsx";

// 端末の表示の部品（docs/nd-factory/terminal-panel.md）。本物の xterm.js を描き、入力と出力を引数で受け渡す

const CELL = { width: 10, height: 20 };
const writeText = vi.fn(async () => {});
let style: HTMLStyleElement;
let resized: () => void;
let open: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // jsdom は大きさを持たないので、1 文字を 10 × 20 px として測らせる（xterm.js は 32 文字の幅を測って割る）
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(CELL.width * 32);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(CELL.height);
  vi.stubGlobal("ResizeObserver", class {
    constructor(changed: () => void) {
      resized = changed;
    }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  open = vi.spyOn(window, "open").mockReturnValue(null);
  style = document.createElement("style");
  style.textContent = readFileSync(join(import.meta.dirname, "../src/ui/tokens.generated.css"), "utf8");
  document.head.append(style);
});
afterEach(() => {
  unmountAll();
  style.remove();
  showTheme("standard");
  Reflect.deleteProperty(navigator, "clipboard");
  writeText.mockClear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function opened() {
  const sent: string[] = [];
  const sizes: TerminalSize[] = [];
  let view: TerminalView | undefined;
  const { host } = render(<TerminalDisplay onReady={(ready) => void (view = ready)} onInput={(text) => void sent.push(text)} onResize={(size) => void sizes.push(size)} />);
  await until(() => expect(view).toBeDefined());
  const field = host.querySelector("textarea")!;
  return {
    host,
    sent,
    sizes,
    /** 出力を書き、text が表に出るまで待つ。text は、書いた出力の最後に置く */
    async print(output: string, text: string) {
      view!.write(new TextEncoder().encode(output + text));
      await until(() => expect(host.querySelector(".xterm-rows")?.textContent).toContain(text));
    },
    paste(text: string) {
      const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { getData: () => text } });
      act(() => void field.dispatchEvent(event));
    },
    /** キーボードで 1 文字を打つ */
    type(char: string) {
      act(() => void field.dispatchEvent(new KeyboardEvent("keypress", { key: char, charCode: char.charCodeAt(0), bubbles: true })));
    },
    press: (key: string) => click([...host.querySelectorAll(".nd-terminal-keys > button")].find((button) => button.textContent === key)),
  };
}

const BRACKETED_ON = "\x1b[?2004h";
const band = (host: HTMLElement) => host.querySelector(".nd-terminal-paste");

it("端末の並びとして読めない出力を受けても、ブラウザーのコンソールに診断を書かずに、続きを描く", async () => {
  const diagnostics = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { print } = await opened();
  await print("\x7f\x1b[é\r\n", "ready$");
  expect(diagnostics).not.toHaveBeenCalled();
});

describe("貼り付け", () => {
  it("括弧つきの貼り付けを受けない間に複数行を貼ると、送らずに行の数を出し、「貼り付ける」で送る", async () => {
    const { host, sent, paste } = await opened();
    paste("one\ntwo\r\nthree");
    expect(band(host)?.textContent).toContain("3 行を貼り付けます。改行ごとに実行されます");
    expect(sent).toEqual([]);
    click(buttonNamed(host, "貼り付ける"));
    expect(sent).toEqual(["one\rtwo\rthree"]);
    expect(band(host)).toBeNull();
  });

  it("「1 行にする」は改行を空白に替え、最後の改行も送らない", async () => {
    const { host, sent, paste } = await opened();
    paste("one\ntwo\n");
    click(buttonNamed(host, "1 行にする"));
    expect(sent).toEqual(["one two"]);
    expect(band(host)).toBeNull();
  });

  it("「やめる」は何も送らずに帯を消す", async () => {
    const { host, sent, paste } = await opened();
    paste("one\ntwo");
    click(buttonNamed(host, "やめる"));
    expect(sent).toEqual([]);
    expect(band(host)).toBeNull();
  });

  it("括弧つきの貼り付けを受ける間の複数行と、改行の無い文は、帯を出さずに貼る", async () => {
    const { host, sent, paste, print } = await opened();
    paste("one");
    await print(BRACKETED_ON, "$");
    paste("one\ntwo");
    expect(band(host)).toBeNull();
    expect(sent).toEqual(["one", "\x1b[200~one\rtwo\x1b[201~"]);
  });

  it("タブと改行のほかの制御文字（C0・DEL・C1）を除いてから貼るので、括弧を閉じて抜けられない", async () => {
    const { sent, paste, print } = await opened();
    await print(BRACKETED_ON, "$");
    paste("a\tb\x1b[201~\x00\x07\x7f\x9b\nc");
    expect(sent).toEqual(["\x1b[200~a\tb[201~\rc\x1b[201~"]);
  });
});

describe("キーの列", () => {
  it("キーごとの文字を送る", async () => {
    const { sent, press } = await opened();
    for (const key of ["Esc", "Tab", "↑", "↓", "←", "→", "|", "~", "/"]) press(key);
    expect(sent).toEqual(["\x1b", "\t", "\x1b[A", "\x1b[B", "\x1b[D", "\x1b[C", "|", "~", "/"]);
  });

  it("矢印は、コマンドが切り替えたモード（less・vim など）の符号で送る", async () => {
    const { sent, press, print } = await opened();
    await print("\x1b[?1h", "$");
    press("↑");
    expect(sent).toEqual(["\x1bOA"]);
  });

  it("Ctrl は、次に打った 1 文字だけを制御文字にする。もう一度押すとやめる", async () => {
    const { host, sent, press, type } = await opened();
    const isOn = () => host.querySelector(".nd-terminal-keys [aria-pressed]")?.getAttribute("aria-pressed");
    press("Ctrl");
    expect(isOn()).toBe("true");
    expect(sent).toEqual([]);
    type("c");
    expect(isOn()).toBe("false");
    type("c");
    press("Ctrl");
    press("Ctrl");
    type("d");
    expect(sent).toEqual(["\x03", "c", "d"]);
  });

  it("Ctrl は矢印では使い切らず、貼り付けた文には当てない", async () => {
    const { sent, press, paste, type } = await opened();
    press("Ctrl");
    press("↑");
    type("r");
    press("Ctrl");
    paste("cd");
    type("c");
    expect(sent).toEqual(["\x1b[A", "\x12", "cd", "c"]);
  });
});

describe("大きさ", () => {
  it("置いた所の大きさが変わると、列と行を合わせて知らせる。隠れて大きさが無い間は知らせない", async () => {
    const { host, sizes } = await opened();
    const screen = host.querySelector<HTMLElement>(".nd-terminal-screen")!;
    resized();
    expect(sizes).toEqual([]);
    Object.assign(screen.style, { width: "414px", height: "200px" });
    vi.spyOn(screen, "clientWidth", "get").mockReturnValue(414);
    vi.spyOn(screen, "clientHeight", "get").mockReturnValue(200);
    resized();
    // 列は、過去の行のスクロールバー（14 px）を除いた幅で決まる
    expect(sizes).toEqual([{ cols: 40, rows: 10 }]);
  });
});

/** #rrggbb を、jsdom が返す rgb() の形にする */
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(", ")})`;

describe("配色", () => {
  it("トークンから端末の色を作り、テーマを替えると開いたままの端末にも当たる", async () => {
    const { host, print } = await opened();
    await print("\x1b[31m", "red");
    const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(`--color-${name}`).trim();
    const shown = () => ({
      ground: getComputedStyle(host.querySelector(".xterm-scrollable-element")!).backgroundColor,
      red: getComputedStyle([...host.querySelectorAll(".xterm-rows span")].find((span) => span.textContent === "red")!).color,
    });
    const expected = () => ({ ground: rgb(token("surface")), red: rgb(token("terminal-red")) });
    const before = shown();
    expect(before).toEqual(expected());
    act(() => showTheme("monokai"));
    await until(() => expect(shown()).toEqual(expected()));
    expect(shown().ground).not.toBe(before.ground);
    expect(shown().red).not.toBe(before.red);
    expect(host.querySelector(".xterm-rows")?.textContent).toContain("red");
  });
});

/** 1 行目の最初の文字を押す。times が 2 なら、語を選ぶ */
const pressFirstCell = async (host: HTMLElement, times = 1) => {
  const at = { bubbles: true, clientX: 5, clientY: 10, detail: times };
  const target = host.querySelector(".xterm-screen")!;
  await act(async () => void target.dispatchEvent(new MouseEvent("mousemove", at)));
  act(() => {
    target.dispatchEvent(new MouseEvent("mousedown", at));
    target.dispatchEvent(new MouseEvent("mouseup", at));
  });
};

describe("コピー", () => {
  it("選んでいるときの Ctrl+C は選んだ所を写し、選んでいないときはシェルへ送る", async () => {
    const { host, sent, print } = await opened();
    await print("word ", "$");
    const ctrlC = () => act(async () => void host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "c", keyCode: 67, ctrlKey: true, bubbles: true, cancelable: true })));
    await pressFirstCell(host, 2);
    await ctrlC();
    expect(writeText).toHaveBeenCalledWith("word");
    expect(sent).toEqual([]);
    await ctrlC();
    expect(sent).toEqual(["\x03"]);
  });
});

describe("会話の端末での文字の選択", () => {
  // xterm.js は、Node.js の中では OS を macOS と見分けないので、選べたことは見られない。渡した設定を見る
  it("macOS で Option を押しながらのドラッグで文字を選べる設定にする（#3407）", async () => {
    const opening = vi.spyOn(Terminal.prototype, "open");
    await opened();
    expect((opening.mock.contexts[0] as Terminal).options.macOptionClickForcesSelection).toBe(true);
  });
});

describe("出力からの守り", () => {
  it.each([
    ["URL らしい文字", "", "https://docs.example.com/a "],
    ["OSC 8 のリンク", "\x1b]8;;https://docs.example.com/a\x07", "見た目の文\x1b]8;;\x07"],
  ])("%s を押すと、行き先の全体を確かめてから開く", async (_name, before, text) => {
    const { host, print } = await opened();
    await print(before + text, "$");
    await pressFirstCell(host);
    expect(host.ownerDocument.querySelector("dialog .nd-url")?.textContent).toBe("https://docs.example.com/a");
    expect(open).not.toHaveBeenCalled();
    click(buttonNamed(document.body, "開く"));
    expect(open).toHaveBeenCalledWith("https://docs.example.com/a", "_blank", "noopener,noreferrer");
  });

  it("OSC 52 はクリップボードへ書かず、題の書き換えはページの題を変えない", async () => {
    const { sent, print } = await opened();
    const title = document.title;
    await print("\x1b]52;c;aGVsbG8=\x07\x1b]52;c;?\x07\x1b]0;evil\x07\x1b]2;evil\x07", "$");
    expect(writeText).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(document.title).toBe(title);
  });
});
