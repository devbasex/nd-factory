import { useContext, useEffect, useLayoutEffect } from "react";
import { useI18n } from "../../i18n/context.ts";
import { HostSlot, TerminalHostContext } from "../frame/panel-hosts.tsx";
import { closeTerminalPanel, raiseTerminal, terminalsOfSession, useRestoringTerminals, useTerminalPanels } from "./terminal-panels.ts";

// 1 つずつ出す幅（640 px 未満）のターミナル（docs/nd-factory/terminal-panel.md の「幅ごとの形」）。会話から開くパネル（side-panel.tsx）の、上の題と中身

type SessionProps = { containerId: string };

/** 上に出す、開いているターミナルの題と「×」。2 つ以上あれば、題で切り替える */
export function TerminalSwitch({ containerId }: SessionProps) {
  const { t } = useI18n();
  const { rows, front } = terminalsOfSession(useTerminalPanels(), containerId);
  return (
    <ul className="nd-terminal-switch" aria-label={t("local.terminal.switch")}>
      {rows.map(({ id, number }) => {
        const title = t("local.terminal.title", { number });
        return (
          <li key={id} data-selected={id === front?.id}>
            {rows.length === 1 ? (
              <span>{title}</span>
            ) : (
              <button type="button" aria-current={id === front?.id} onClick={() => raiseTerminal(id)}>
                {title}
              </button>
            )}
            <button
              type="button"
              aria-label={t("local.terminal.close", { number })}
              onClick={({ currentTarget }) => {
                // 押した「×」は消えるので、フォーカスを先にパネルへ移す
                currentTarget.closest("aside")?.focus({ preventScroll: true });
                closeTerminalPanel(id);
              }}
            >
              ×
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** スマートフォンのキーボードに隠れる高さを CSS へ渡し、キーの列をキーボードの上に置く。キーボードは、固定した要素の下端を動かさない */
function useKeyboardHeight(): void {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (viewport === null) return;
    const { style } = document.documentElement;
    const measure = () => style.setProperty("--nd-keyboard-height", `${Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)}px`);
    measure();
    viewport.addEventListener("resize", measure);
    viewport.addEventListener("scroll", measure);
    return () => {
      viewport.removeEventListener("resize", measure);
      viewport.removeEventListener("scroll", measure);
      style.removeProperty("--nd-keyboard-height");
    };
  }, []);
}

/** 前に出ているターミナル 1 つ。読み込み直した後、戻すかを決めるまでは、つなぎ直していることを出す */
export function TerminalSingle({ containerId }: SessionProps) {
  const { t } = useI18n();
  const host = useContext(TerminalHostContext);
  const isRestoring = useRestoringTerminals();
  const id = terminalsOfSession(useTerminalPanels(), containerId).front?.id;
  useKeyboardHeight();
  useEffect(() => {
    if (id !== undefined) host?.onShown(id);
  }, [id]);
  if (id === undefined && isRestoring) {
    return (
      <div className="nd-terminal-notice" role="status" data-terminal-notice="reconnecting">
        <p>{t("local.terminal.reconnecting")}</p>
      </div>
    );
  }
  return host === null || id === undefined ? null : <HostSlot key={id} host={host.hostOf(id)} />;
}
