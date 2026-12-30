// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "@nd-factory/core/log";
import { MessageComposer, type MessageComposerProps } from "../src/screens/local/message-composer.tsx";
import { browserRecognizer, type Recognizer, startVoice, type VoiceEnd } from "../src/screens/local/voice-input.ts";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// 会話の入力欄の音声入力（#1605、docs/nd-factory/voice-input.md）。認識は作り物に替える

afterEach(unmountAll);

const SPOKEN = "秘密の内容を話した";

/** 作り物の認識。話した文字と失敗を、テストから返す */
function fakeRecognizer() {
  const made: (Recognizer & { started: boolean; aborted: boolean })[] = [];
  const make = () => {
    const recognition = {
      lang: "",
      continuous: false,
      interimResults: false,
      started: false,
      aborted: false,
      onresult: null,
      onerror: null,
      onend: null,
      onspeechstart: null,
      onspeechend: null,
      start() {
        recognition.started = true;
      },
      abort() {
        recognition.aborted = true;
      },
    } as Recognizer & { started: boolean; aborted: boolean };
    made.push(recognition);
    return recognition;
  };
  const last = () => made.at(-1)!;
  const say = (...parts: string[]) => {
    const results = parts.map((transcript) => Object.assign([{ transcript, confidence: 1 }], { isFinal: true }));
    act(() => {
      last().onresult?.call(last() as unknown as SpeechRecognition, { results } as unknown as SpeechRecognitionEvent);
    });
  };
  const fail = (error: string) => {
    act(() => {
      last().onerror?.call(last() as unknown as SpeechRecognition, { error } as SpeechRecognitionErrorEvent);
    });
  };
  return { make, made, last, say, fail };
}

const spyLog = () => {
  const calls: unknown[] = [];
  const log: Logger = { info: (...a) => calls.push(a), warn: (...a) => calls.push(a), error: (...a) => calls.push(a), child: () => log };
  return { log, calls };
};

describe("認識の口", () => {
  it("対話の言語を認識の言語へ写し、話している間の途中の文字を続けて返し、入れると止めてマイクを離す", () => {
    const fake = fakeRecognizer();
    const heard: string[] = [];
    const ends: VoiceEnd[] = [];
    const control = startVoice(fake.make, "ja", { heard: (text) => heard.push(text), speaking: () => {}, ended: (end) => ends.push(end) });
    expect([fake.last().lang, fake.last().continuous, fake.last().interimResults, fake.last().started]).toEqual(["ja-JP", true, true, true]);
    fake.say("テストを", "直して");
    control.finish();
    expect([heard, ends, fake.last().aborted]).toEqual([["テストを直して"], [{ kind: "done" }], true]);
  });

  it("ブラウザーが自分で認識を終えたら入れると同じにし、取り消しの後の aborted では失敗にしない", () => {
    const fake = fakeRecognizer();
    const ends: VoiceEnd[] = [];
    startVoice(fake.make, "en", { heard: () => {}, speaking: () => {}, ended: (end) => ends.push(end) });
    act(() => fake.last().onend?.call(fake.last() as unknown as SpeechRecognition, new Event("end")));
    const other = startVoice(fake.make, "en", { heard: () => {}, speaking: () => {}, ended: (end) => ends.push(end) });
    other.cancel();
    fake.fail("aborted");
    expect(ends).toEqual([{ kind: "done" }, { kind: "cancelled" }]);
  });

  it.each([
    ["not-allowed", "not-allowed"],
    ["service-not-allowed", "service-not-allowed"],
    ["audio-capture", "audio-capture"],
    ["network", "offline"],
    ["no-speech", "no-speech"],
    ["language-not-supported", "language-not-supported"],
    ["bad-grammar", "failed"],
  ])("失敗 %s を理由 %s にする", (error, reason) => {
    const fake = fakeRecognizer();
    const ends: VoiceEnd[] = [];
    startVoice(fake.make, "ja", { heard: () => {}, speaking: () => {}, ended: (end) => ends.push(end) }, spyLog().log);
    fake.fail(error);
    expect(ends).toEqual([{ kind: "failed", reason }]);
  });

  it("聞き取った文字をログに書かず、失敗はブラウザーが返した種類だけを書く", () => {
    const fake = fakeRecognizer();
    const { log, calls } = spyLog();
    startVoice(fake.make, "ja", { heard: () => {}, speaking: () => {}, ended: () => {} }, log);
    fake.say(SPOKEN);
    fake.fail("network");
    expect(calls).toEqual([["voice input failed", { reason: "network" }]]);
  });

  it("ブラウザーが認識を持たなければ null、接頭辞つきの名前だけでも使う", () => {
    class Webkit {}
    expect(browserRecognizer({})).toBeNull();
    expect(browserRecognizer({ webkitSpeechRecognition: Webkit as unknown as new () => SpeechRecognition })?.()).toBeInstanceOf(Webkit);
  });
});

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
  now: 0,
  delayReason: "local.message.delay.unknown",
  send: vi.fn(),
  withdraw: vi.fn(),
  approvalPath: null,
  stop: null,
  stopState: null,
  ...over,
});

const said = (host: HTMLElement) => host.querySelector("[data-part=voice-said]")?.textContent;

describe("入力欄", () => {
  it("話した文字は欄に入るだけで送らず、送るときは手で書いた文と同じ形で渡す。ログに中身を出さない", () => {
    const fake = fakeRecognizer();
    const send = vi.fn();
    const logged = [vi.spyOn(console, "info"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "log")];
    const { host } = render(<MessageComposer {...props({ send, recognizer: fake.make })} />);
    click(buttonNamed(host, "音声入力を始める"));
    fake.say(SPOKEN);
    click(buttonNamed(host, "入力する"));
    const box = host.querySelector("textarea")!;
    expect([box.value, send.mock.calls.length]).toEqual([SPOKEN, 0]);
    click(buttonNamed(host, "送る"));
    expect(send.mock.calls.map(([text, images]) => [text, images])).toEqual([[SPOKEN, []]]);
    expect(JSON.stringify(logged.flatMap((spy) => spy.mock.calls))).not.toContain(SPOKEN);
  });

  it("録音中の Esc は取り消しで、応答の停止を送らない", () => {
    const fake = fakeRecognizer();
    const stop = vi.fn();
    const { host } = render(<MessageComposer {...props({ stop, working: true, recognizer: fake.make })} />);
    click(buttonNamed(host, "音声入力を始める"));
    fake.say(SPOKEN);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect([host.querySelector("textarea")!.value, stop.mock.calls.length, buttonNamed(host, "音声入力を始める") !== undefined]).toEqual(["", 0, true]);
  });

  const press = (key: string) =>
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });

  it("録音中は 1 行で送り先まで示して「入力する」へ移り、入れると文字の数を、取り消すと取り消したことを読み上げる", () => {
    const fake = fakeRecognizer();
    const { host } = render(<MessageComposer {...props({ recognizer: fake.make })} />);
    const box = host.querySelector("textarea")!;
    typeInto(box, "前の文");
    click(buttonNamed(host, "音声入力を始める"));
    const line = () => host.querySelector("[data-part=voice]")?.textContent ?? null;
    expect(line()).toContain("録音中 0:00");
    expect(line()).toContain("音声はブラウザーの音声認識へ送られます");
    expect(document.activeElement).toBe(buttonNamed(host, "入力する"));
    expect([box.readOnly, said(host)]).toEqual([true, expect.stringContaining("録音を始めました")]);
    fake.say("こんにちは");
    expect(box.value).toBe("前の文こんにちは");
    click(buttonNamed(host, "取り消す"));
    expect([box.value, line(), said(host), fake.last().aborted]).toEqual(["前の文", null, "音声入力を取り消しました", true]);

    click(buttonNamed(host, "音声入力を始める"));
    fake.say("こんにちは");
    click(buttonNamed(host, "入力する"));
    expect([box.value, box.readOnly, document.activeElement === box, said(host)]).toEqual(["前の文こんにちは", false, true, "5 文字を入力しました"]);
  });

  it("録音中に欄で Enter を押しても送らない", () => {
    const fake = fakeRecognizer();
    const send = vi.fn();
    const { host } = render(<MessageComposer {...props({ send, recognizer: fake.make })} />);
    click(buttonNamed(host, "音声入力を始める"));
    fake.say("こんにちは");
    host.querySelector("textarea")!.focus();
    press("Enter");
    expect(send).not.toHaveBeenCalled();
  });

  it("ブラウザーが対応しないか、マイクを許可していなければ、理由を出し、書きかけの文と送信はそのまま使える", () => {
    const alert = (host: HTMLElement) => host.querySelector('[data-part="voice-error"][role="alert"]')?.textContent;
    const send = vi.fn();
    const none = render(<MessageComposer {...props({ send, recognizer: null })} />).host;
    click(buttonNamed(none, "音声入力を始める"));
    expect(alert(none)).toContain("このブラウザーは音声入力に対応していません");
    typeInto(none.querySelector("textarea"), "手で書いた文");
    click(buttonNamed(none, "送る"));
    expect(send.mock.calls.map(([text]) => text)).toEqual(["手で書いた文"]);

    const fake = fakeRecognizer();
    const denied = render(<MessageComposer {...props({ recognizer: fake.make })} />).host;
    typeInto(denied.querySelector("textarea"), "書きかけ");
    click(buttonNamed(denied, "音声入力を始める"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fake.fail("not-allowed");
    expect(alert(denied)).toContain("マイクが許可されていません");
    const box = denied.querySelector("textarea")!;
    expect([box.value, box.readOnly, buttonNamed(denied, "音声入力を始める")?.disabled]).toEqual(["書きかけ", false, false]);
  });
});

// 根拠は今の実装の出力
describe("入力欄の録音（現状固定）", () => {
  it("欄に触れていれば、選んだ範囲を話した文字に替え、カーソルをその後に置く。取り消すと選んだ範囲の終わりに戻す", () => {
    const fake = fakeRecognizer();
    const { host } = render(<MessageComposer {...props({ recognizer: fake.make })} />);
    const box = host.querySelector("textarea")!;
    typeInto(box, "あいうえお");
    const select = () => act(() => {
      box.focus();
      box.setSelectionRange(1, 3);
      box.dispatchEvent(new Event("select", { bubbles: true }));
    });
    select();
    click(buttonNamed(host, "音声入力を始める"));
    fake.say("ABC");
    click(buttonNamed(host, "入力する"));
    expect([box.value, box.selectionStart, box.selectionEnd]).toEqual(["あABCえお", 4, 4]);
    select();
    click(buttonNamed(host, "音声入力を始める"));
    fake.say("ん");
    click(buttonNamed(host, "取り消す"));
    expect([box.value, box.selectionStart, box.selectionEnd]).toEqual(["あABCえお", 3, 3]);
  });

  it("タブが裏へ回ると話した文字を入れて終え、ほかのページへ移るとマイクを離す", () => {
    const fake = fakeRecognizer();
    const { host, rerender } = render(<MessageComposer {...props({ recognizer: fake.make })} />);
    const visibility = vi.spyOn(document, "visibilityState", "get");
    click(buttonNamed(host, "音声入力を始める"));
    fake.say("こんにちは");
    visibility.mockReturnValue("hidden");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    visibility.mockRestore();
    expect([host.querySelector("textarea")!.value, fake.last().aborted, said(host)]).toEqual(["こんにちは", true, "5 文字を入力しました"]);
    click(buttonNamed(host, "音声入力を始める"));
    expect(fake.last().aborted).toBe(false);
    rerender(<p />);
    expect(fake.last().aborted).toBe(true);
  });

  it("始めるときに失敗したら、録音中にせず理由を出す。声が聞こえている間だけ、大きさの棒を動かす", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = fakeRecognizer();
    let broken = true;
    const make = () => {
      const recognition = fake.make();
      if (broken) recognition.start = () => { throw new Error("busy"); };
      return recognition;
    };
    const { host } = render(<MessageComposer {...props({ recognizer: make })} />);
    click(buttonNamed(host, "音声入力を始める"));
    expect([host.querySelector("[data-part=voice]"), host.querySelector("[data-part=voice-error]") !== null, said(host)]).toEqual([null, true, ""]);
    broken = false;
    click(buttonNamed(host, "音声入力を始める"));
    const level = () => host.querySelector(".nd-voice-level")?.getAttribute("data-speaking");
    expect([host.querySelector("[data-part=voice-error]"), level()]).toEqual([null, "false"]);
    act(() => fake.last().onspeechstart?.call(fake.last() as unknown as SpeechRecognition, new Event("speechstart")));
    expect(level()).toBe("true");
  });
});
