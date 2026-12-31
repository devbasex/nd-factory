import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "../src/i18n/context.ts";
import { OpenTerminalContext } from "../src/screens/frame/open-terminal.ts";
import { type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { connectCommand, TerminalDialog } from "../src/screens/local/terminal-dialog.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// 「⋯」の「ターミナルに接続」のダイアログ（docs/nd-factory/terminal-panel.md の「「ターミナルに接続」のダイアログ」。#3407）

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
const ATTACH = "tmux -L ndf-lanes attach -t session";
const SHELL = `docker exec -it -e TERM=xterm-256color -w /work/acme-app nd-${SES} bash`;

type Props = ComponentProps<typeof TerminalDialog>;
type At = { state?: string; online?: boolean; connected?: boolean; hasPanel?: boolean; hasRepository?: boolean; containerId?: string; locale?: "ja" | "en" };

function open({ state = "running", online = true, connected = true, hasPanel = true, hasRepository = true, containerId = SES, locale = "ja" }: At = {}) {
  const machine = { machine_id: "mch_1", name: "acme-pc", state: connected ? "online" : "offline", paused: false, key_storage: "secure_enclave" } as Props["machine"];
  const session = { machine_id: "mch_1", container_id: containerId, session_id: "claude-1" } as Props["session"];
  const container = { machine_id: "mch_1", session_id: containerId, state, repository: "acme/acme-app" } as Props["container"];
  const feed = { containers: [container], machines: [machine], rows: [], followsMoves: false } as unknown as SessionFeed;
  const onClose = vi.fn();
  const openTerminal = vi.fn();
  const { host } = render(
    <SessionFeedContext value={feed}>
      <OpenTerminalContext value={hasPanel ? openTerminal : null}>
        <TerminalDialog machine={machine} session={session} container={hasRepository ? container : null} online={online} onClose={onClose} />
      </OpenTerminalContext>
    </SessionFeedContext>,
    createI18n(locale, "UTC", () => NOW),
  );
  return { dialog: host.querySelector("dialog")!, onClose, openTerminal };
}

const tabsOf = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLElement>('[role="tab"]')];
const selectedOf = (dialog: HTMLElement) => dialog.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
const commandsOf = (dialog: HTMLElement) => [...dialog.querySelectorAll("pre")].map((one) => one.textContent);
const headingsOf = (dialog: HTMLElement) => [...dialog.querySelectorAll("h3")].map((one) => one.textContent);
const press = (key: string, shiftKey = false) => act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true })));
/** 「PC のターミナル」のタブを開く */
function openPc(at: At = {}) {
  const { dialog } = open(at);
  click(buttonNamed(dialog, "PC のターミナル"));
  return dialog;
}

afterEach(unmountAll);

describe("2 つのタブ", () => {
  it("初めに「ターミナルパネル」を開き、押したタブの中身に替わる", () => {
    const { dialog } = open();
    expect(tabsOf(dialog).map((tab) => tab.textContent)).toEqual(["ターミナルパネル", "PC のターミナル"]);
    expect(selectedOf(dialog)).toBe("ターミナルパネル");
    click(buttonNamed(dialog, "PC のターミナル"));
    expect(selectedOf(dialog)).toBe("PC のターミナル");
    expect(commandsOf(dialog)).toEqual([SHELL, ATTACH]);
  });

  it("左右の矢印・Home・End でタブを移り、フォーカスと中身もすぐ替わる", () => {
    const { dialog } = open();
    act(() => tabsOf(dialog)[0]!.focus());
    const moved = ["ArrowRight", "ArrowRight", "ArrowLeft", "Home", "End"].map((key) => {
      press(key);
      expect(document.activeElement?.textContent).toBe(selectedOf(dialog));
      return [selectedOf(dialog), commandsOf(dialog).length];
    });
    const [panel, pc] = [["ターミナルパネル", 1], ["PC のターミナル", 2]];
    expect(moved).toEqual([pc, panel, pc, panel, pc]);
  });

  it("2 つ目のタブを選んでいるときも、Shift+Tab でダイアログの最後のボタンへ回る", () => {
    openPc();
    press("Tab", true);
    expect(document.activeElement?.textContent).toBe("閉じる");
  });
});

describe("「ターミナルパネル」のタブ", () => {
  it("会話に入るコマンドとシェルへの戻り方を出し、docker のコマンドと実行する PC を出さない", () => {
    const { dialog } = open();
    expect(headingsOf(dialog)).toEqual(["会話に入る"]);
    expect(commandsOf(dialog)).toEqual([ATTACH]);
    expect(dialog.textContent).toContain("Ctrl+B の後に D");
    expect(dialog.textContent).not.toContain("docker");
    expect(dialog.textContent).not.toContain("実行する PC");
  });

  it("ボタンの所に、シークレットの使い方と、閉じる前にコマンドをコピーしておくことを書く", () => {
    const entry = open().dialog.querySelector('[data-part="terminal-panel"]')!;
    expect(entry.textContent).toMatch(/渡したシークレットを使えます。.*会話に残したくないものは、シェルで入力します/);
    expect(entry.textContent).toMatch(/このダイアログは閉じます。.*先に下のコマンドをコピーしておくと、開いたパネルに貼り付けられます/);
  });

  it("「ターミナルパネルで開く」を押すと、ダイアログを閉じてターミナルを開く", () => {
    const { dialog, onClose, openTerminal } = open();
    click(buttonNamed(dialog, "ターミナルパネルで開く"));
    expect(onClose).toHaveBeenCalledOnce();
    expect(openTerminal).toHaveBeenCalledOnce();
  });

  it.each([
    [{ state: "stopped" }, "再開すると開けます"],
    [{ online: false }, "オンラインになると開けます"],
    [{ connected: false }, "PC と接続していません"],
  ])("開けないとき（%o）は、ボタンと閉じることの文の代わりに理由を出し、コマンドと戻り方は残す", (at, says) => {
    const { dialog } = open(at);
    expect(dialog.querySelector('[data-part="terminal-panel"] [role="note"]')?.textContent).toContain(says);
    expect(dialog.querySelector('[data-part="terminal-panel"] a')?.textContent).toBe("connected" in at ? "PC の設定" : undefined);
    expect(buttonNamed(dialog, "ターミナルパネルで開く")).toBeUndefined();
    expect(dialog.textContent).not.toContain("このダイアログは閉じます");
    expect(commandsOf(dialog)).toEqual([ATTACH]);
    expect(dialog.textContent).toContain("Ctrl+B の後に D");
  });
});

describe("「PC のターミナル」のタブ", () => {
  it("実行する PC と、シェルを開く・会話に入るの 2 つを番号の順に出し、戻り方とシークレットの使い方を添える", () => {
    const dialog = openPc();
    expect(dialog.querySelector('[data-part="run-on-machine"]')?.textContent).toContain("acme-pc");
    expect(headingsOf(dialog)).toEqual(["1. コンテナのシェルを開く", "2. そのシェルから会話に入る"]);
    expect(commandsOf(dialog)).toEqual([SHELL, ATTACH]);
    expect([...dialog.querySelectorAll("pre")].map((one) => one.closest("section")!.querySelector("button")!.getAttribute("aria-label"))).toEqual(["シェルを開くコマンドをコピー", "会話に入るコマンドをコピー"]);
    expect(dialog.querySelector('[data-part="terminal-shell"]')?.textContent).toMatch(/渡したシークレットを使えます。.*会話に残したくないものは、シェルで入力します/);
    expect(dialog.querySelector('[data-part="terminal-attach"]')?.textContent).toContain("Ctrl+B の後に D");
  });

  it("リポジトリの名前が届いていなければ、順はそのままで、作業フォルダーの指定だけを省く", () => {
    const { dialog } = open({ hasPanel: false, hasRepository: false });
    expect(headingsOf(dialog)).toEqual(["1. コンテナのシェルを開く", "2. そのシェルから会話に入る"]);
    expect(commandsOf(dialog)).toEqual([SHELL.replace(" -w /work/acme-app", ""), ATTACH]);
  });
});

it("文字の選び方は両方のタブで同じ文にし、F8 と、docker exec で会話へ直に入るコマンドはどちらにも出さない", () => {
  const select = "Windows と Linux では Shift、macOS では Option を押しながらドラッグします";
  for (const dialog of [open().dialog, openPc()]) {
    expect(dialog.textContent).toContain(select);
    expect(dialog.textContent).not.toContain("F8");
    expect(commandsOf(dialog).filter((command) => /docker.*tmux/.test(command!))).toEqual([]);
  }
});

it("英語の文言でも、2 つのタブに同じものを出す", () => {
  const { dialog } = open({ locale: "en" });
  expect(tabsOf(dialog).map((tab) => tab.textContent)).toEqual(["Terminal panel", "PC terminal"]);
  expect(dialog.textContent).toContain("hold Shift on Windows and Linux, or Option on macOS");
  click(buttonNamed(dialog, "PC terminal"));
  expect(headingsOf(dialog)).toEqual(["1. Open a shell in the container", "2. Enter the conversation from that shell"]);
});

describe("タブを出さない会話", () => {
  it("パネルの入口が無い会話では、「PC のターミナル」の中身だけを出す", () => {
    const { dialog } = open({ hasPanel: false });
    expect(tabsOf(dialog)).toEqual([]);
    expect(buttonNamed(dialog, "ターミナルパネルで開く")).toBeUndefined();
    expect(dialog.querySelector('[data-part="run-on-machine"]')).not.toBeNull();
    expect(commandsOf(dialog)).toEqual([SHELL, ATTACH]);
  });

  it("自分で作った開発コンテナの会話では、会話を続けるコマンドだけを出す", () => {
    const { dialog } = open({ containerId: "dev-0" });
    expect(tabsOf(dialog)).toEqual([]);
    expect(dialog.textContent).toContain("この会話の作業フォルダーで次のコマンドを実行すると、会話を続けられます");
    expect(commandsOf(dialog)).toEqual(["claude --resume claude-1"]);
  });
});

it("ターミナルでの選択の案内に出すコマンドは、PC のターミナルから 1 つで会話の端末へ入る", () => {
  expect(connectCommand({ container_id: SES, session_id: "a" })).toBe(`docker exec -it -e TERM=xterm-256color nd-${SES} ${ATTACH}`);
});
