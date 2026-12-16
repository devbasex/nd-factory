import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppUpdate, type AppUpdate } from "../../src/sw/update.ts";
import { MessageComposer } from "../../src/screens/local/message-composer.tsx";
import { TextField } from "../../src/ui/text-field.tsx";
import { UpdateNotice } from "../../src/ui/update-notice.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "../support/render.tsx";

afterEach(() => {
  unmountAll();
  Reflect.deleteProperty(navigator, "locks");
});

// 取られたロックと、放されたかを覚える
function stubLocks() {
  const held = new Set<string>();
  const request = async (name: string, options: unknown, fn: () => Promise<void>) => {
    const key = `${name} ${JSON.stringify(options)}`;
    held.add(key);
    await fn();
    held.delete(key);
  };
  Object.defineProperty(navigator, "locks", { value: { request }, configurable: true });
  return held;
}
const DRAFT = ['nd-draft {"mode":"shared"}'];
const settle = () => act(async () => {});

describe("書きかけの印", () => {
  it("手元の会話の欄は、文がある間だけロックを持ち、空に戻すと放す", async () => {
    const held = stubLocks();
    const { host } = render(<MessageComposer inputs={[]} online busy={false} working={false} stopped={false} now={0} delayReason="local.message.delay.unknown" terminalWaiting={false} send={() => {}} withdraw={() => {}} />);
    expect([...held]).toEqual([]);
    typeInto(host.querySelector("textarea"), "続けて");
    expect([...held]).toEqual(DRAFT);
    typeInto(host.querySelector("textarea"), "");
    await settle();
    expect([...held]).toEqual([]);
  });

  it("1 行の欄は、開いたときの値のままなら持たず、欄が消えると放す", async () => {
    const held = stubLocks();
    const field = (value: string) => <TextField label="名前" value={value} onChange={() => {}} />;
    const { rerender } = render(field("acme"));
    expect([...held]).toEqual([]);
    rerender(field("acme 2"));
    expect([...held]).toEqual(DRAFT);
    rerender(<p />);
    await settle();
    expect([...held]).toEqual([]);
  });
});

describe("新しい版の知らせ", () => {
  it("待つ版があるときだけ出し、書きかけの文があれば理由を出す", async () => {
    let onWaiting = () => {};
    const apply = vi.fn<AppUpdate["apply"]>(async () => "writing");
    const update: AppUpdate = { watch: (fn) => ((onWaiting = fn), () => {}), apply };
    const { host } = render(<UpdateNotice update={update} />);
    expect(host.textContent).toBe("");
    act(() => onWaiting());
    expect(host.querySelector('[role="status"]')?.textContent).toContain("新しいバージョンがあります");
    expect(apply).not.toHaveBeenCalled();
    click(buttonNamed(host, "新しいバージョンに切り替える"));
    await settle();
    expect(host.textContent).toContain("入力中のメッセージがあるので切り替えていません");
  });

  it("表示へ戻るたびに新しい版を探し、待つ版が無いまま押したら読み直す", async () => {
    const registration = Object.assign(new EventTarget(), { waiting: null, installing: null, update: vi.fn(async () => {}) });
    const container = Object.assign(new EventTarget(), { ready: Promise.resolve(registration), getRegistration: async () => registration });
    const request = async (_name: string, _options: unknown, fn: (lock: unknown) => unknown) => fn({});
    const reload = vi.fn();
    const update = createAppUpdate({ navigator: { serviceWorker: container, locks: { request } }, document, location: { reload } } as never);
    const onWaiting = vi.fn();
    const stop = update.watch(onWaiting);
    await settle();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(registration.update).toHaveBeenCalledTimes(1);
    expect(onWaiting).not.toHaveBeenCalled();
    expect(await update.apply()).toBe("switching");
    expect(reload).toHaveBeenCalledTimes(1);
    stop();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(registration.update).toHaveBeenCalledTimes(1);
  });
});
