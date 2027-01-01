import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import type { ColorScheme } from "../../ui/themes.ts";

// 端末の表示（xterm.js。docs/nd-factory/terminal-panel.md の「端末の表示」）。terminal-display.tsx が、初めて使うときに遅れて読む。
// クリップボードの部品（addon-clipboard）を入れず、題とベルの知らせも受けないので、出力からクリップボード・題・音には届かない

const FONT_FAMILY = "ui-monospace, 'BIZ UDGothic', 'Noto Sans Mono CJK JP', monospace";
const FONT_SIZE_PX = 14;
/** WCAG 2.2 の AA。コマンドが選んだ色の組が読めなければ、xterm.js が文字の明るさを直す */
const MIN_CONTRAST = 4.5;

/** 配色のトークンから作る端末の色。選んでいないタブの端末は文書から外れていて色を引けないので、トークンを持つ文書の根から引く。明るい 8 色は、赤からシアンまでをもとの 8 色と同じにする */
function themeOf(scheme: ColorScheme): ITheme {
  const style = getComputedStyle(document.documentElement);
  const color = (name: string): string => style.getPropertyValue(`--color-${name}`).trim();
  const text = color("text");
  const muted = color("muted");
  const surface = color("surface");
  const red = color("terminal-red");
  const green = color("terminal-green");
  const yellow = color("terminal-yellow");
  const blue = color("terminal-blue");
  const magenta = color("terminal-magenta");
  const cyan = color("terminal-cyan");
  return {
    background: surface,
    foreground: text,
    cursor: text,
    cursorAccent: surface,
    selectionBackground: color("selected"),
    ...(scheme === "light" ? { black: text, white: muted } : { black: color("side"), white: text }),
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    brightBlack: muted,
    brightRed: red,
    brightGreen: green,
    brightYellow: yellow,
    brightBlue: blue,
    brightMagenta: magenta,
    brightCyan: cyan,
    brightWhite: text,
  };
}

type TerminalEvents = {
  /** 打った文字と、端末が自分で返す知らせ */
  readonly onData: (data: string) => void;
  /** 貼り付けようとした文。端末にはまだ入れていない */
  readonly onPaste: (text: string) => void;
  readonly onResize: (size: TerminalSize) => void;
  /** 出力のリンクを押した */
  readonly onLink: (href: string) => void;
};

/** 選んだ所をクリップボードへ写し、選択を外す。写せなければ、選んだままにする */
async function copySelection(term: Terminal): Promise<void> {
  try {
    await navigator.clipboard.writeText(term.getSelection());
    term.clearSelection();
  } catch {
    // ブラウザーが断った
  }
}

export type OpenedTerminal = ReturnType<typeof openTerminalIn>;

/** host の中に端末を描く */
export function openTerminalIn(host: HTMLElement, scheme: ColorScheme, inputLabel: string, { onData, onPaste, onResize, onLink }: TerminalEvents) {
  const term = new Terminal({
    // unicode の口に要る
    allowProposedApi: true,
    fontFamily: FONT_FAMILY,
    fontSize: FONT_SIZE_PX,
    // 会話の端末（tmux）ではドラッグを tmux が受ける。macOS では、Option を押しながらのドラッグで文字を選べるようにする（ほかの OS の Shift は既定で効く）
    macOptionClickForcesSelection: true,
    minimumContrastRatio: MIN_CONTRAST,
    theme: themeOf(scheme),
    linkHandler: { activate: (_event, href) => onLink(href) },
    // 読めない並びの診断をブラウザーのコンソールに書かせない。縮まないファイルの cat では 1 MB ごとに数千件になる
    logLevel: "off",
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.loadAddon(new WebLinksAddon((_event, href) => onLink(href)));
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown" || !event.ctrlKey || event.altKey || event.metaKey || event.key.toLowerCase() !== "c") return true;
    if (!term.hasSelection() && !event.shiftKey) return true;
    // Ctrl+Shift+C は、選んでいなくても、ブラウザーの開発者ツールを開かせない
    event.preventDefault();
    if (term.hasSelection()) void copySelection(term);
    return false;
  });
  // xterm.js が受けるより先に、貼り付けを受ける
  const catchPaste = (event: ClipboardEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    onPaste(event.clipboardData?.getData("text/plain") ?? "");
  };
  host.addEventListener("paste", catchPaste, true);
  term.open(host);
  term.textarea?.setAttribute("aria-label", inputLabel);
  // 隠れている間は大きさが無いので、列と行を変えない
  const fitToHost = (): void => {
    if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
  };
  fitToHost();
  term.onData(onData);
  term.onResize(({ cols, rows }) => onResize({ cols, rows }));
  const observer = new ResizeObserver(fitToHost);
  observer.observe(host);

  return {
    size: (): TerminalSize => ({ cols: term.cols, rows: term.rows }),
    view: {
      reset(screen: string) {
        term.reset();
        term.write(screen);
      },
      write: (output: Uint8Array) => term.write(output),
    },
    /** 今の配色のトークンを読み直す */
    recolor(next: ColorScheme) {
      term.options.theme = themeOf(next);
    },
    /** キーの列から打つ。打った文字と同じく onData に届く */
    type: (data: string) => term.input(data),
    paste: (text: string) => term.paste(text),
    focus: () => term.focus(),
    takesBracketedPaste: () => term.modes.bracketedPasteMode,
    usesApplicationArrows: () => term.modes.applicationCursorKeysMode,
    dispose() {
      observer.disconnect();
      host.removeEventListener("paste", catchPaste, true);
      term.dispose();
    },
  };
}
