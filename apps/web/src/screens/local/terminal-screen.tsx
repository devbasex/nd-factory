import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { useColorScheme, useShownTheme } from "../../ui/color-theme.ts";
import { useExternalLink } from "../../ui/external-link.ts";
import { type OpenedTerminal, openTerminalIn } from "./terminal-code.ts";
import { applyCtrl, arrowText, cleanPaste, pasteAsOneLine, pasteLines, TERMINAL_KEYS } from "./terminal-input.ts";
import type { TerminalView } from "./terminal-tabs.ts";

// 端末の表示と、複数行の貼り付けの帯・640 px 未満のキーの列（docs/nd-factory/terminal-panel.md）。中継とタブは知らず、入力・出力・大きさは引数で受け渡す

export type TerminalScreenProps = {
  /** 端末の表示ができた。view に出力を書き、focus で入力を受け始める */
  readonly onReady: (view: TerminalView, size: TerminalSize, focus: () => void) => void;
  /** 打った文字か貼り付けた文 */
  readonly onInput: (text: string) => void;
  readonly onResize: (size: TerminalSize) => void;
};

export function TerminalScreen(props: TerminalScreenProps) {
  const { t } = useI18n();
  const { follow, dialog } = useExternalLink();
  const theme = useShownTheme();
  const scheme = useColorScheme();
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<OpenedTerminal>(null);
  // 確かめている貼り付け
  const [pasting, setPasting] = useState<string | null>(null);
  const [isCtrlOn, setCtrlOn] = useState(false);

  const paste = (text: string): void => {
    // Ctrl は打つ 1 文字のためのもので、貼った文には当てない
    setCtrlOn(false);
    latest.current.isCtrlOn = false;
    setPasting(null);
    terminal.current?.paste(text);
    terminal.current?.focus();
  };
  const onPaste = (raw: string): void => {
    const text = cleanPaste(raw);
    if (text === "") return;
    // 括弧つきの貼り付けを受けないシェルでは、改行ごとに実行されるので、先に確かめる
    if (text.includes("\n") && terminal.current?.takesBracketedPaste() !== true) setPasting(text);
    else paste(text);
  };
  const onData = (data: string): void => {
    const controlled = latest.current.isCtrlOn ? applyCtrl(data) : null;
    if (controlled !== null) {
      latest.current.isCtrlOn = false;
      setCtrlOn(false);
    }
    latest.current.props.onInput(controlled ?? data);
  };

  // 端末は 1 度だけ作るので、端末からは最後に描いたときの関数を呼ぶ
  const latest = useRef({ props, onPaste, onData, isCtrlOn });
  useEffect(() => {
    latest.current = { props, onPaste, onData, isCtrlOn };
  });
  useEffect(() => {
    if (host.current === null) return;
    const opened = openTerminalIn(host.current, scheme, t("local.terminal.input"), {
      onData: (data) => latest.current.onData(data),
      onPaste: (text) => latest.current.onPaste(text),
      onResize: (size) => latest.current.props.onResize(size),
      onLink: follow,
    });
    terminal.current = opened;
    latest.current.props.onReady(opened.view, opened.size(), opened.focus);
    return () => {
      terminal.current = null;
      opened.dispose();
    };
    // 配色は下で当て直す。言語を替えても、開いた端末を作り直さない
  }, []);
  useEffect(() => terminal.current?.recolor(scheme), [theme, scheme]);

  const press = (key: (typeof TERMINAL_KEYS)[number]): void => {
    if ("ctrl" in key) setCtrlOn(!isCtrlOn);
    else terminal.current?.type("arrow" in key ? arrowText(key.arrow, terminal.current.usesApplicationArrows()) : key.text);
  };

  return (
    <div className="nd-terminal">
      <div className="nd-terminal-screen" ref={host} />
      {pasting === null ? null : (
        <div className="nd-terminal-paste">
          <span role="alert">{t("local.terminal.pasteLines", { count: pasteLines(pasting) })}</span>
          <Button variant="primary" onClick={() => paste(pasting)}>
            {t("local.terminal.paste")}
          </Button>
          <Button onClick={() => paste(pasteAsOneLine(pasting))}>{t("local.terminal.pasteOneLine")}</Button>
          <Button
            onClick={() => {
              setPasting(null);
              terminal.current?.focus();
            }}
          >
            {t("local.terminal.pasteCancel")}
          </Button>
        </div>
      )}
      <div className="nd-terminal-keys" role="group" aria-label={t("local.terminal.keys")}>
        {TERMINAL_KEYS.map((key) => (
          // 押しても端末からフォーカスを外さず、キーボードを閉じさせない
          <button key={key.label} type="button" aria-pressed={"ctrl" in key ? isCtrlOn : undefined} onMouseDown={(event) => event.preventDefault()} onClick={() => press(key)}>
            {key.label}
          </button>
        ))}
      </div>
      {dialog}
    </div>
  );
}
