// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageComposer } from "../src/screens/local/message-composer.tsx";
import { all, one } from "./support/app-dom.ts";
import { render, typeInto, unmountAll } from "./support/render.tsx";

// 会話の入力欄の命令の候補（#1492。local-conversation.md の「命令の候補」）の、欄のキーと押す操作。
// 絞り込みの決まりは command-candidates.test.ts、狭い幅で欄と送るボタンを隠さないことは e2e（command-menu.spec.ts）が見る
vi.mock("../src/screens/local/caret-line.ts", () => ({ caretLine: () => ({ first: true, last: true }) }));

afterEach(unmountAll);

type Props = ComponentProps<typeof MessageComposer>;
const COMMANDS: Props["commands"] = {
  skills: [
    { name: "ndf:release", description: "Release a merged change." },
    { name: "ndf:cross-review", description: "Review a PR with several AIs." },
  ],
  builtins: ["compact", "clear"],
};

function open(commands: Props["commands"] = COMMANDS, skillsRemaining?: number) {
  const send = vi.fn();
  const stop = vi.fn();
  render(
    <MessageComposer
      inputs={[]} landed={new Set()} history={() => ["前に送った文"]} online busy={false} takesImages={false} working stopped={false} resumable now={0}
      delayReason="local.message.delay.unknown" send={send} withdraw={vi.fn()} approvalPath={null} stop={stop} stopState={null} commands={commands} skillsRemaining={skillsRemaining}
    />,
  );
  const box = one("textarea") as HTMLTextAreaElement;
  const press = (key: string, init: KeyboardEventInit = {}) => act(() => void box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
  return { box, press, stop, type: (text: string) => typeInto(box, text), sent: () => send.mock.calls.map(([text]) => text) };
}
const names = () => all('[role="listbox"] [role="option"]').map((row) => row.dataset["command"]);
const selected = () => all('[role="listbox"] [aria-selected="true"]').map((row) => row.dataset["command"]);
const note = () => all('[data-part="not-command"]').length;

describe("命令の候補", () => {
  it("欄の先頭の / で説明つきの候補を出し、欄が選んでいる行を指す。当たりが無いか、文の途中の / では出さない", () => {
    const { box, type } = open();
    type("/");
    expect(names()).toEqual(["clear", "compact", "ndf:cross-review", "ndf:release"]);
    expect(one("[data-command='compact']").textContent).toContain("[まとめ方の指示]");
    expect(one("[data-command='ndf:release']").textContent).toContain("Release a merged change.");
    expect(box.getAttribute("aria-activedescendant")).toBe(one('[aria-selected="true"]').id);
    type("/ndfcross");
    expect(names()).toEqual(["ndf:cross-review"]);
    for (const text of ["/zzz", "/compact ", "見て /tmp/notes.md", "1 行目\n/compact"]) {
      type(text);
      expect(names(), text).toEqual([]);
    }
  });

  it("↑・↓ は端で止まり、Enter は選んだ命令を欄に入れるだけで送らない。引数を足した次の Enter で送る", () => {
    const { box, press, type, sent } = open();
    type("/");
    press("ArrowUp");
    expect(selected()).toEqual(["clear"]);
    for (let n = 0; n < 5; n += 1) press("ArrowDown");
    expect(selected()).toEqual(["ndf:release"]);
    press("Enter");
    expect([box.value, names(), sent()]).toEqual(["/ndf:release ", [], []]);
    type("/ndf:release 先週の分");
    press("Enter");
    expect(sent()).toEqual(["/ndf:release 先週の分"]);
  });

  it("Tab でも押しても、選んだ命令が欄に入る", () => {
    const { box, press, type } = open();
    type("/com");
    press("Tab");
    expect(box.value).toBe("/compact ");
    type("/ndf");
    act(() => {
      for (const kind of ["mousedown", "mouseup", "click"]) one("[data-command='ndf:release']").dispatchEvent(new MouseEvent(kind, { bubbles: true, cancelable: true }));
    });
    expect(box.value).toBe("/ndf:release ");
  });

  it("Esc は一覧だけを閉じて応答を止めず、同じ文の間は開き直さない。閉じた後の Esc は応答を止める", () => {
    const { box, press, type, stop } = open();
    type("/cl");
    press("Escape");
    expect([names(), box.value, stop.mock.calls.length]).toEqual([[], "/cl", 0]);
    type("/cle");
    expect(names()).toEqual(["clear"]);
    type("");
    press("Escape");
    expect(stop).toHaveBeenCalledOnce();
  });

  it("変換中のキーでは候補を動かさない", () => {
    const { box, press, type, sent } = open();
    type("/");
    for (const key of ["ArrowDown", "Enter", "Tab", "Escape"]) press(key, { isComposing: true });
    expect([selected(), box.value, sent()]).toEqual([["clear"], "/", []]);
  });

  it("この会話の命令でない / の文は、命令として動かないと知らせて、そのまま送る", () => {
    const { press, type, sent } = open();
    type("/deploy now");
    expect(note()).toBe(1);
    press("Enter");
    expect(sent()).toEqual(["/deploy now"]);
  });

  it("候補を上限で切っていれば、一覧の下に残りの数と全部を見る方法を出し、候補に無い / の文を命令でないと言い切らない（#4025）", () => {
    const { type } = open(COMMANDS, 12);
    type("/");
    expect(names()).toHaveLength(4);
    expect(one('[data-part="command-menu"] [data-part="remaining"]').textContent).toMatch(/^ほかに 12 件あります。.*全部は、この会話で/);
    // 読み上げの一覧には、選べる行だけを入れる
    expect(all('[role="listbox"] [data-part="remaining"]')).toEqual([]);
    type("/deploy now");
    expect(note()).toBe(0);
    expect(one('[data-part="unlisted-command"]').textContent).toContain("ほかに 12 件あります。");
  });

  it("残りの数が届いていなければ、候補だけを出す（#4025）", () => {
    open().type("/");
    expect([names().length, all('[data-part="remaining"]').length]).toEqual([4, 0]);
  });

  it("命令の一覧を受け取れない版の nd ランタイムの会話では、候補も知らせも出さずに送る", () => {
    const { box, press, type, sent } = open(null);
    type("/clear");
    expect([names(), note(), box.getAttribute("aria-autocomplete")]).toEqual([[], 0, null]);
    press("Enter");
    expect(sent()).toEqual(["/clear"]);
  });
});
