// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageComposer, type MessageComposerProps } from "../src/screens/local/message-composer.tsx";
import { ConfirmDialog } from "../src/ui/confirm-dialog.tsx";
import { Menu } from "../src/ui/menu.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// 会話のページの Esc で、送信中の文を取り消すか、動いている応答を止める（#1163・#2374）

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

const PENDING = { input_id: "inp_1", question_id: null, answers: ["送信中の文"], state: "pending", created_at: "2026-01-02T00:00:00.000Z" } as unknown as MessageComposerProps["inputs"][number];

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

  it("送信中の文があれば、応答を止めずに、最後の 1 つを取り消す", () => {
    const [stop, withdraw] = [vi.fn(), vi.fn()];
    render(<MessageComposer {...props({ stop, withdraw, inputs: [PENDING] })} />);
    press(document.body);
    expect([withdraw.mock.calls.map(([id]) => id), stop.mock.calls.length]).toEqual([["inp_1"], 0]);
  });

  it("作成の返事を待つ間は、ほかの操作を送っていても 1 回だけ取り消せる", () => {
    const cancel = vi.fn();
    render(<MessageComposer {...props({ busy: true, sending: { created: false, cancel } })} />);
    press(document.body);
    press(document.body);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("停止中の会話では、待っている文を Esc で取り消さない", () => {
    const withdraw = vi.fn();
    render(<MessageComposer {...props({ stop: null, stopped: true, withdraw, inputs: [PENDING] })} />);
    press(document.body);
    expect(withdraw).not.toHaveBeenCalled();
  });

  it("Esc の案内は、タッチの端末では出さない", () => {
    const hint = () => render(<MessageComposer {...props()} />).host.querySelector(".nd-halt")?.textContent;
    expect(hint()).toContain("Esc でも止められます");
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse"), addEventListener: () => {}, removeEventListener: () => {} }));
    expect(hint()).toBe("応答を止める");
    vi.unstubAllGlobals();
  });
});

// どちらの操作も onHalt で受け、同じ場面で起きないことを見る
describe.each([
  ["応答を止める", (onHalt: () => void) => props({ stop: onHalt })],
  ["送信を取り消す", (onHalt: () => void) => props({ withdraw: onHalt, inputs: [PENDING] })],
])("ほかが受ける Esc では「%s」をしない", (_action, propsOf) => {
  it.each([
    ["変換の途中", { isComposing: true }],
    ["Safari の変換の確定", { keyCode: 229 }],
  ])("%s の Esc では起こさない", (_name, init) => {
    const stop = vi.fn();
    render(<MessageComposer {...propsOf(stop)} />);
    press(document.body, init);
    expect(stop).not.toHaveBeenCalled();
  });

  it("確認のダイアログが開いているときは、ダイアログを閉じる方を先にし、起こさない", () => {
    const stop = vi.fn();
    const onClose = vi.fn();
    const { host } = render(
      <>
        <MessageComposer {...propsOf(stop)} />
        <ConfirmDialog reason="lost" open title="確認" body="本文" confirmLabel="はい" onConfirm={() => {}} onClose={onClose} />
      </>,
    );
    press(host.querySelector("dialog button")!);
    expect([onClose.mock.calls.length, stop.mock.calls.length]).toEqual([1, 0]);
  });

  it("メニューが開いているときは、メニューを閉じる方を先にし、起こさない", () => {
    const stop = vi.fn();
    const { host } = render(
      <>
        <MessageComposer {...propsOf(stop)} />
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
