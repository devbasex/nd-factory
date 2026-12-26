// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageComposer, type MessageComposerProps } from "../src/screens/local/message-composer.tsx";
import { buttonNamed, render, typeInto, unmountAll } from "./support/render.tsx";

// 入力欄のキー（#771・#782）。jsdom は字の位置を測れないので、カーソルがいつも 1 行目にあることにする。
// 複数行と折り返した行での動きは e2e（local-chat.spec.ts）が見る
vi.mock("../src/screens/local/caret-line.ts", () => ({ caretLine: () => ({ first: true, last: true }) }));

afterEach(unmountAll);

const props = (over: Partial<MessageComposerProps> = {}): MessageComposerProps => ({
  inputs: [],
  landed: new Set(),
  history: () => ["前に送った文"],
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
const open = (over: Partial<MessageComposerProps> = {}) => {
  const { host } = render(<MessageComposer {...props(over)} />);
  const box = host.querySelector("textarea")!;
  const press = (key: string, init: KeyboardEventInit = {}) => act(() => void box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
  return { host, box, press };
};

describe("上下キーの履歴", () => {
  it("履歴の文を送ると、たどる前の書きかけの文が戻る", () => {
    const send = vi.fn();
    const { box, press } = open({ send });
    typeInto(box, "書きかけ");
    press("ArrowUp");
    expect(box.value).toBe("前に送った文");
    press("Enter");
    expect([box.value, send.mock.calls.map(([text]) => text)]).toEqual(["書きかけ", ["前に送った文"]]);
  });

  it.each<[string, KeyboardEventInit, Partial<MessageComposerProps>]>([
    ["Shift つき", { shiftKey: true }, {}],
    ["Alt つき", { altKey: true }, {}],
    ["Ctrl つき", { ctrlKey: true }, {}],
    ["Meta つき", { metaKey: true }, {}],
    ["変換中", { isComposing: true }, {}],
    ["Safari の変換の確定", { keyCode: 229 }, {}],
    ["送信中", {}, { busy: true }],
  ])("%s の上キーは、履歴を動かさない", (_name, init, over) => {
    const { box, press } = open(over);
    typeInto(box, "書きかけ");
    press("ArrowUp", init);
    expect(box.value).toBe("書きかけ");
  });
});

it.each<[string, KeyboardEventInit]>([
  ["変換中", { isComposing: true }],
  ["Safari の変換の確定", { keyCode: 229 }],
])("%s の Enter では送らない", (_name, init) => {
  const send = vi.fn();
  const { box, press } = open({ send });
  typeInto(box, "にほんご");
  press("Enter", init);
  expect([box.value, send.mock.calls.length]).toEqual(["にほんご", 0]);
});

it("「!」で始まる文にだけ、コマンドとして実行されないと欄の上に出す。送ることは止めない（#782）", () => {
  const send = vi.fn();
  const { host, box, press } = open({ send });
  const note = () => host.querySelector('[data-part="not-command"]')?.textContent ?? null;
  for (const text of ["直して! お願い", "1 行目\n! git status", "/clear"]) {
    typeInto(box, text);
    expect(note()).toBeNull();
  }
  typeInto(box, "! git status");
  expect(note()).toContain("コマンドとしては実行されません");
  press("Enter");
  expect([note(), send.mock.calls.map(([text]) => text)]).toEqual([null, ["! git status"]]);
});

it("応答中は、書きかけがあっても「応答を止める」と「送る」の両方を押せる。応答が無ければ止めるボタンを出さない", () => {
  const { host, box } = open();
  expect([buttonNamed(host, "応答を止める")?.disabled, buttonNamed(host, "送る")?.disabled]).toEqual([false, true]);
  typeInto(box, "書きかけ");
  expect([buttonNamed(host, "応答を止める")?.disabled, buttonNamed(host, "送る")?.disabled]).toEqual([false, false]);
  expect(buttonNamed(open({ stop: null }).host, "応答を止める")).toBeUndefined();
});

it("承認を待つ会話の欄は、ここに書いても承認にならないと読み上げでも伝える（#951）", () => {
  const { host, box } = open({ approvalPath: "/approvals" });
  expect(host.querySelector(`[id="${box.getAttribute("aria-describedby")}"]`)?.textContent).toBe("ここに入力しても許可や承認にはなりません。");
});
