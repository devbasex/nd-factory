import { describe, expect, it } from "vitest";
import { createSystemMessages, type SystemMessage } from "../src/ui/system-messages.ts";
import { shiftOf } from "../src/ui/toast-place.ts";

// システムメッセージを出す口（#2224）。閉じたものと見せ終えたものを、読み直し・読み込み直しで出し直さない

const memory = () => {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value) };
};
const oneStorage = () => {
  const storage = memory();
  return () => storage;
};
const docker: SystemMessage = { scope: "pc-1", kind: "collector", mark: "docker", style: "action", title: "acme-pc", text: "Docker が止まっています", record: { lines: [], targets: [] } };
const done: SystemMessage = { scope: "pc-1", kind: "update", mark: "done:1", style: "notice", title: "acme-pc", text: "更新しました", record: { lines: [], targets: [] } };
const kinds = (store: ReturnType<typeof createSystemMessages>) => store.snapshot().map(({ scope, kind }) => `${scope}/${kind}`);

describe("システムメッセージの口", () => {
  it("同じ出どころの同じ種類は 1 つだけにし、読み直すたびに今の文へ書き替える", () => {
    const store = createSystemMessages(oneStorage());
    store.sync(["pc-1"], [docker]);
    store.sync(["pc-1"], [{ ...docker, text: "新しい文" }]);
    expect(store.snapshot().map(({ text }) => text)).toEqual(["新しい文"]);
  });

  it("対処が要る知らせは、読み直しても残り、直ると消える", () => {
    const store = createSystemMessages(oneStorage());
    store.sync(["pc-1"], [docker]);
    store.sync(["pc-1"], [docker]);
    expect(kinds(store)).toEqual(["pc-1/collector"]);
    store.sync(["pc-1"], []);
    expect(kinds(store)).toEqual([]);
  });

  it("閉じた知らせは、読み直しでもページの読み込み直しでも出さず、一度直ってからまた起きたら出す", () => {
    const storage = memory();
    const store = createSystemMessages(() => storage);
    store.sync(["pc-1"], [docker]);
    store.close("pc-1/collector");
    store.sync(["pc-1"], [docker]);
    expect(kinds(store)).toEqual([]);
    const reopened = createSystemMessages(() => storage);
    reopened.sync(["pc-1"], [docker]);
    expect(kinds(reopened)).toEqual([]);
    reopened.sync(["pc-1"], []);
    reopened.sync(["pc-1"], [docker]);
    expect(kinds(reopened)).toEqual(["pc-1/collector"]);
  });

  it("見せ終えた「更新しました」は、読み込み直しても同じ更新では出さず、次の更新では出す", () => {
    const storage = memory();
    const store = createSystemMessages(() => storage);
    store.sync(["pc-1"], [done]);
    store.shown("pc-1/update");
    store.sync(["pc-1"], [done]);
    expect(kinds(store)).toEqual(["pc-1/update"]);
    const reopened = createSystemMessages(() => storage);
    reopened.sync(["pc-1"], [done]);
    expect(kinds(reopened)).toEqual([]);
    reopened.sync(["pc-1"], [{ ...done, mark: "done:2" }]);
    expect(kinds(reopened)).toEqual(["pc-1/update"]);
  });

  it("進んでいるものを閉じても、結果は出す", () => {
    const store = createSystemMessages(oneStorage());
    store.sync(["pc-1"], [{ ...done, mark: "underway:1", style: "progress" }]);
    store.close("pc-1/update");
    store.sync(["pc-1"], [{ ...done, mark: "failed:1", style: "action" }]);
    expect(kinds(store)).toEqual(["pc-1/update"]);
  });

  it("ほかの所が同じことを言っている間は出さないが、直ったとみなさず、閉じたことを忘れない", () => {
    const store = createSystemMessages(oneStorage());
    const offline = { ...docker, kind: "offline" };
    store.sync(["pc-1"], [offline]);
    store.close("pc-1/offline");
    store.sync(["pc-1"], [{ ...offline, quiet: true }]);
    store.sync(["pc-1"], [offline]);
    expect(kinds(store)).toEqual([]);
  });

  it("まとめを出し終えたら、まとめに入る出どころのメッセージを単独では出さず、まとめが無くなってからの出来事は出す", () => {
    const store = createSystemMessages(oneStorage());
    const group: SystemMessage = { ...done, scope: "group", kind: "v1", mark: "v1" };
    const own = { ...done, group: "group/v1" };
    store.sync(["pc-1", "group"], [group, { ...own, quiet: true }]);
    expect(kinds(store)).toEqual(["group/v1"]);
    store.close("group/v1");
    store.sync(["pc-1", "group"], [{ ...group, quiet: true }, own]);
    expect(kinds(store)).toEqual([]);
    store.sync(["pc-1", "group"], []);
    store.sync(["pc-1", "group"], [{ ...group, quiet: true }, own]);
    expect(kinds(store)).toEqual(["pc-1/update"]);
  });

  it("渡した出どころのほかのメッセージは変えない", () => {
    const store = createSystemMessages(oneStorage());
    store.sync(["pc-1", "pc-2"], [docker, { ...docker, scope: "pc-2" }]);
    store.sync(["pc-1"], []);
    expect(kinds(store)).toEqual(["pc-2/collector"]);
  });

  it("端末に書けなくても、開いている間は閉じたままにする", () => {
    const store = createSystemMessages(() => {
      throw new Error("denied");
    });
    store.sync(["pc-1"], [docker]);
    store.close("pc-1/collector");
    store.sync(["pc-1"], [docker]);
    expect(kinds(store)).toEqual([]);
  });
});

describe("トーストを端から離す幅", () => {
  const box = { left: 900, right: 1280, top: 600, bottom: 700 };

  it("横に重ならないものは避けない", () => {
    expect(shiftOf(box, [{ left: 0, right: 900, top: 500, bottom: 720 }], "bottom", 600)).toBe(0);
  });

  it("入力欄の上へ避け、避けた先でフォーカスした要素に当たれば、その上まで避ける", () => {
    const composer = { left: 300, right: 1000, top: 620, bottom: 720 };
    expect(shiftOf(box, [composer], "bottom", 600)).toBe(88);
    expect(shiftOf(box, [composer, { left: 950, right: 1000, top: 560, bottom: 590 }], "bottom", 600)).toBe(148);
  });

  it("上の端に置くときは下へ避け、避けきれなければ null を返す", () => {
    const top = { left: 0, right: 390, top: 60, bottom: 160 };
    expect(shiftOf(top, [{ left: 300, right: 340, top: 50, bottom: 94 }], "top", 600)).toBe(42);
    expect(shiftOf(top, [{ left: 0, right: 390, top: 0, bottom: 800 }], "top", 600)).toBeNull();
  });
});
