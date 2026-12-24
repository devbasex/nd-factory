// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageComposer, type MessageComposerProps } from "../src/screens/local/message-composer.tsx";
import { ConfirmDialog } from "../src/ui/confirm-dialog.tsx";
import { Menu } from "../src/ui/menu.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// 会話のページの Esc で、動いている応答を止める（#1163）

afterEach(unmountAll);

const props = (over: Partial<MessageComposerProps> = {}): MessageComposerProps => ({
  inputs: [],
  landed: new Set(),
  history: () => [],
  online: true,
  busy: false,
  takesImages: false,
  working: true,
  stopped: false,
  resumable: true,
  now: 0,
  delayReason: "local.message.delay.unknown",
  send: vi.fn(),
  withdraw: vi.fn(),
  approvalPath: null,
  stop: vi.fn(),
  stopState: null,
  ...over,
});

const press = (target: EventTarget, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
};

describe("Esc で応答を止める", () => {
  it("応答が動いているとき、欄の中でも外でも Esc で停止のボタンと同じ停止を送り、書きかけの文は残す", () => {
    const stop = vi.fn();
    const { host } = render(<MessageComposer {...props({ stop })} />);
    press(document.body);
    const box = host.querySelector("textarea")!;
    typeInto(box, "書きかけ");
    press(box);
    expect([stop.mock.calls.length, box.value]).toEqual([2, "書きかけ"]);
  });

  it.each([
    ["応答が動いていない", { stop: null }],
    ["停止を送っている途中", { stopState: "stopping" as const }],
    ["ほかの操作を送っている途中", { busy: true }],
    ["つながっていない", { online: false }],
  ])("%s ときは何もしない", (_name, over) => {
    const stop = vi.fn();
    render(<MessageComposer {...props({ stop, ...over })} />);
    const event = press(document.body);
    expect([event.defaultPrevented, stop.mock.calls.length]).toEqual([false, 0]);
  });

  it.each([
    ["変換の途中", { isComposing: true }],
    ["Safari の変換の確定", { keyCode: 229 }],
  ])("%s の Esc では止めない", (_name, init) => {
    const stop = vi.fn();
    render(<MessageComposer {...props({ stop })} />);
    press(document.body, init);
    expect(stop).not.toHaveBeenCalled();
  });

  it("確認のダイアログが開いているときは、ダイアログを閉じる方を先にし、止めない", () => {
    const stop = vi.fn();
    const onClose = vi.fn();
    const { host } = render(
      <>
        <MessageComposer {...props({ stop })} />
        <ConfirmDialog reason="lost" open title="確認" body="本文" confirmLabel="はい" onConfirm={() => {}} onClose={onClose} />
      </>,
    );
    press(host.querySelector("dialog button")!);
    expect([onClose.mock.calls.length, stop.mock.calls.length]).toEqual([1, 0]);
  });

  it("メニューが開いているときは、メニューを閉じる方を先にし、止めない", () => {
    const stop = vi.fn();
    const { host } = render(
      <>
        <MessageComposer {...props({ stop })} />
        <Menu label="メニュー" name="メニュー">
          {() => <button type="button">項目</button>}
        </Menu>
      </>,
    );
    click(buttonNamed(host, "メニュー"));
    press(buttonNamed(host, "項目")!);
    expect([host.querySelector(".nd-menu-button")!.getAttribute("aria-expanded"), stop.mock.calls.length]).toEqual(["false", 0]);
  });
});
