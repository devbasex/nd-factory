// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionTabContext } from "../src/screens/frame/session-tab.ts";
import { MessageComposer, type MessageComposerProps } from "../src/screens/local/message-composer.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// 入力欄の表示の選び方の現状固定（#2955）。欄の上の 1 行の優先順・止めるボタンの選び方・停止中の表示・欄の案内文を、今の出力のまま固定する

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Input = MessageComposerProps["inputs"][number];
const input = (id: string, state: Input["state"], over: Partial<Input> = {}) => ({ input_id: id, question_id: null, answers: [`文 ${id}`], state, created_at: "2026-01-02T00:00:00.000Z", ...over }) as Input;

const props = (over: Partial<MessageComposerProps> = {}): MessageComposerProps => ({
  inputs: [],
  landed: new Set(),
  history: () => [],
  online: true,
  busy: false,
  takesImages: false,
  working: false,
  stopped: false,
  resumable: true,
  now: Date.parse("2026-01-02T00:00:00.000Z"),
  delayReason: "local.message.delay.unknown",
  send: vi.fn(),
  withdraw: vi.fn(),
  approvalPath: null,
  stop: null,
  stopState: null,
  activity: <p data-part="activity">動いている</p>,
  ...over,
});
const open = (over: Partial<MessageComposerProps> = {}) => {
  const { host, rerender } = render(<MessageComposer {...props(over)} />);
  // 欄の上に出ている行（無ければ null）
  const line = () => host.querySelector("form > [data-part]:not([data-part=composer-resume]), form > .nd-dock-text")?.getAttribute("data-part") ?? (host.querySelector("form > .nd-error") === null ? null : "error");
  const submit = () => act(() => void host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  return { host, line, submit, box: host.querySelector("textarea")!, update: (next: Partial<MessageComposerProps>) => rerender(<MessageComposer {...props({ ...over, ...next })} />) };
};
const FAILED = input("f", "failed", { failure: "not_delivered" });

describe("欄の上の 1 行", () => {
  it("外からの行・空の案内・送れなかった文・書いている間の知らせ・停止の様子・動いていることの順に、1 つだけ出す", () => {
    const { line, submit, box, update } = open({ alert: <p data-part="alert">だめ</p>, inputs: [FAILED], stopState: "stopping", approvalPath: "/approvals" });
    submit();
    const seen = [line()];
    update({ alert: null, inputs: [FAILED], stopState: "stopping", approvalPath: "/approvals" });
    seen.push(line());
    typeInto(box, "! 書きかけ");
    seen.push(line());
    update({ alert: null, inputs: [], stopState: "stopping", approvalPath: "/approvals" });
    seen.push(line());
    update({ alert: null, inputs: [], stopState: "stopping", approvalPath: null });
    seen.push(line());
    typeInto(box, "書きかけ");
    seen.push(line());
    update({ alert: null, inputs: [], stopState: null, approvalPath: null });
    seen.push(line());
    expect(seen).toEqual(["alert", "error", "sent", "not-approval", "not-command", "stop", "activity"]);
  });

  it("空の案内は 4 秒で消え、欄の説明には結ばない。長すぎる案内は、上限に収まるまで残して結ぶ", () => {
    const { host, line, submit, box } = open();
    const shown = () => [line(), box.getAttribute("aria-invalid"), box.hasAttribute("aria-describedby")];
    submit();
    expect(shown()).toEqual(["error", "true", false]);
    act(() => void vi.advanceTimersByTime(4_000));
    expect(shown()).toEqual(["activity", "false", false]);
    typeInto(box, "あ".repeat(4_002));
    submit();
    typeInto(box, "あ".repeat(4_001));
    act(() => void vi.advanceTimersByTime(4_000));
    expect(shown()).toEqual(["error", "true", true]);
    expect(host.querySelector(`[id="${box.getAttribute("aria-describedby")}"]`)?.getAttribute("role")).toBe("alert");
    typeInto(box, "あ".repeat(4_000));
    expect(shown()).toEqual(["activity", "false", false]);
  });

  it.each<[string, Partial<MessageComposerProps>, string]>([
    ["応答を止めている間", { stopState: "stopping" }, "応答を止めています"],
    ["渡した文を取り消している間", { stopState: "stopping", cancelHanded: () => {} }, "送信を取り消しています"],
    ["止めた結果", { stopState: "local.message.withdrawn" }, "取り消しました"],
  ])("%s の様子を出す", (_name, over, text) => {
    expect(open(over).host.querySelector('[data-part="stop"]')?.textContent).toContain(text);
  });
});

describe("会話に載っていない文", () => {
  it("行には最初の送れなかった文を出し、開くと、取り下げた文・載った文・最後でない渡した文を除いて並べる", () => {
    const landed = input("landed", "claimed");
    const inputs = [input("old", "delivered"), landed, input("gone", "withdrawn"), input("wait", "pending", { images: [{}, {}] as never }), FAILED, input("lost", "failed"), input("secret", "failed", { origin: "secrets_given" as never }), input("last", "delivered")];
    const { host } = open({ inputs, landed: new Set([landed]) });
    expect(host.querySelector("summary")?.textContent).toBe("✕送れませんでした 文 f ");
    expect([...host.querySelectorAll("[data-message]")].map((row) => row.textContent)).toEqual([
      "文 wait画像 2 枚◌送信中",
      "文 f✕会話がメッセージを受け取れなかったため、Claude に届いていませんもう一度送る消す",
      "文 lost✕Claude に届いたか確認できないので、会話に出ていなければもう一度送ってくださいもう一度送る消す",
      "文 last✓Claude が読みました",
    ]);
  });

  it("仕組みの知らせが先に送れなくなっていても、行には人の文を出し、もう一度送ると消すを 1 回で押せる（#3592）", () => {
    const withdraw = vi.fn<MessageComposerProps["withdraw"]>();
    const { host } = open({ inputs: [input("notice", "failed", { origin: "ask_conversation" }), FAILED], withdraw });
    const line = host.querySelector<HTMLElement>('form > [data-part="sent"]')!;
    expect(line.querySelector("summary")?.textContent).toContain("文 f");
    // 行を開かなくても押せるボタン
    const buttons = [...line.querySelectorAll<HTMLButtonElement>(":scope > .nd-sent-actions button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["もう一度送る", "消す"]);
    for (const button of buttons) click(button);
    expect(withdraw.mock.calls.map(([id]) => id)).toEqual(["f", "f"]);
  });

  it.each([false, true])("返事の要らない知らせは、待っていても渡せなくても行に出さず、取り消す文にも数えない（停止中: %s。#3601）", (stopped) => {
    const notice = (id: string, state: Input["state"]) => input(id, state, { origin: "ask_conversation", answers: ["見本（知らせだけで、返事は要りません）。"] });
    const { host, line } = open({ stopped, inputs: [notice("a", "failed"), notice("b", "pending")] });
    expect(line()).toBe("activity");
    expect(buttonNamed(host, "送信を取り消す")).toBeUndefined();
  });

  it("送れなかった文を欄に戻すと書きかけの後ろへ足し、画像つきなら戻せないと伝える。消すと欄は変えない", () => {
    const withdraw = vi.fn<MessageComposerProps["withdraw"]>((_id, _done, onWithdrawn) => onWithdrawn?.());
    const { host, box, update } = open({ withdraw, inputs: [FAILED] });
    typeInto(box, "書きかけ");
    click(buttonNamed(host, "もう一度送る"));
    expect(box.value).toBe("書きかけ\n文 f");
    click(buttonNamed(host, "消す"));
    update({ inputs: [input("i", "failed", { images: [{}] as never })] });
    click(buttonNamed(host, "もう一度送る"));
    expect([box.value, withdraw.mock.calls.map(([id, done]) => [id, done])]).toEqual([
      "書きかけ\n文 f\n文 i",
      [
        ["f", "local.message.returned"],
        ["f", "local.message.removed"],
        ["i", "local.message.image.notReturned"],
      ],
    ]);
  });
});

describe("停止中", () => {
  it("欄と止めるボタンを出さず、最後の待っている文に再開の案内と取り下げを添える", () => {
    const withdraw = vi.fn();
    const { host, line } = open({ stopped: true, stop: () => {}, withdraw, inputs: [input("w", "pending")], resume: <button type="button">再開</button> });
    expect([host.querySelector("textarea"), host.querySelector(".nd-halt"), line()]).toEqual([null, null, "sent"]);
    expect(host.querySelector('[data-part="resume-first"]')).not.toBeNull();
    expect(buttonNamed(host.querySelector<HTMLElement>('[data-part="composer-resume"]')!, "再開")).toBeDefined();
    click(buttonNamed(host, "取り消す"));
    expect(withdraw.mock.calls.map(([id, done]) => [id, done])).toEqual([["w", "local.message.withdrawn"]]);
  });

  it("別の会話が動いていればそこへ案内し、移しているか移した後は案内を出さない。待っている文が無ければ、動いていることの行を出す", () => {
    const { host, line, update } = open({ stopped: true, runningPath: "/sessions/next", inputs: [input("w", "pending")] });
    expect([host.querySelector("form a")?.getAttribute("href"), host.querySelector('[data-part="composer-resume"]'), host.querySelector('[data-part="resume-first"]')]).toEqual(["/sessions/next", null, null]);
    update({ stopped: true, runningPath: null, movedAway: true, inputs: [] });
    expect([host.querySelector("form a"), host.querySelector('[data-part="composer-resume"]'), line()]).toEqual([null, null, "activity"]);
  });
});

describe("止めるボタン", () => {
  it("送っている文・待っている文・渡した文・応答の順に選び、当たる操作だけを起こす", () => {
    const calls: string[] = [];
    const over: Partial<MessageComposerProps> = {
      sending: { created: true, cancel: () => void calls.push("sending") },
      inputs: [input("w1", "pending"), input("w2", "pending")],
      withdraw: (id) => void calls.push(id),
      cancelHanded: () => void calls.push("handed"),
      stop: () => void calls.push("stop"),
    };
    // 押した後は取り消しの途中になるので、段ごとに描き直す
    const names = [{}, { sending: null }, { sending: null, inputs: [] }, { sending: null, inputs: [], cancelHanded: null }].map((next) => {
      const button = open({ ...over, ...next }).host.querySelector<HTMLButtonElement>(".nd-halt button")!;
      click(button);
      return button.textContent;
    });
    expect([names, calls]).toEqual([
      ["送信を取り消す", "送信を取り消す", "送信を取り消す", "応答を止める"],
      ["sending", "w2", "handed", "stop"],
    ]);
  });

  it("取り消しを頼むと押せなくなり、送信が終わると、また押せる。キーボードで押すと欄へフォーカスを移す", () => {
    const { host, box, line, update } = open({ inputs: [input("w", "pending")] });
    const button = () => host.querySelector<HTMLButtonElement>(".nd-halt button")!;
    click(button());
    expect([button().disabled, document.activeElement === box]).toEqual([true, true]);
    update({ busy: true, inputs: [input("w", "pending")] });
    expect([button().disabled, line()]).toEqual([true, "stop"]);
    update({ busy: false, inputs: [input("w", "pending")] });
    expect([button().disabled, line()]).toEqual([false, "activity"]);
  });
});

describe("欄", () => {
  it.each<[string, boolean, boolean, string | null, string]>([
    ["広い幅", false, false, null, "Claude に返信"],
    ["広い幅の処理中", false, true, null, "返信（区切りで読まれます）"],
    ["狭い幅の処理中", true, true, null, "返信（次の区切りで）"],
    ["名前のあるタブ", false, false, "調べもの", "調べもの へ送る"],
    ["名前のあるタブの処理中", true, true, "調べもの", "調べもの へ送る（区切りで読まれます）"],
  ])("%s の案内文", (_name, narrow, working, name, placeholder) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: narrow && query.includes("width"), addEventListener: () => {}, removeEventListener: () => {} }));
    const { host } = render(
      <SessionTabContext value={{ owner: true, focused: true, name }}>
        <MessageComposer {...props({ working })} />
      </SessionTabContext>,
    );
    expect(host.querySelector("textarea")!.placeholder).toBe(placeholder);
  });

  it("下書きは覆われている間は欄へ入れるだけにし、見えたら 1 回だけフォーカスを移す", () => {
    const preset = { text: "質問", count: 1, mode: "append" as const };
    const { box, update } = open({ preset, covered: true });
    expect([box.value, document.activeElement === box]).toEqual(["質問", false]);
    update({ preset, covered: false });
    expect(document.activeElement === box).toBe(true);
    box.blur();
    update({ preset, covered: true });
    update({ preset, covered: false });
    expect(document.activeElement === box).toBe(false);
    update({ preset: { text: "入れ替え", count: 2, mode: "replace" }, covered: false });
    expect([box.value, document.activeElement === box]).toEqual(["入れ替え", true]);
  });
});
