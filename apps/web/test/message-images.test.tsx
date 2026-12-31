// @vitest-environment jsdom
import { splitImageLines } from "@nd-factory/contracts/image-lines";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageComposer } from "../src/screens/local/message-composer.tsx";
import { matchDelivered, sentTexts } from "../src/screens/local/message-history.ts";
import type { LocalInput } from "../src/screens/local/question-answer.tsx";
import { ReadImagesContext, UnitView } from "../src/screens/local/unit-view.tsx";
import { readImagesOf } from "../src/transcript/shown.ts";
import type { DisplayUnit, ImageRef } from "../src/transcript/types.ts";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// 会話の文に添える画像（#1045）。送る前に断る画像とその理由、欄の上の縮小、送った文の行の印

const MB = 1024 * 1024;
/** 大きさだけを持つ画像。中身は作らない */
function imageOf(name: string, { type = "image/png", bytes = 1 } = {}): File {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: bytes });
  return file;
}
let edges: Record<string, number>;
beforeEach(() => {
  edges = {};
  vi.stubGlobal("createImageBitmap", async (file: File) => {
    if (file.name === "broken.png") throw new Error("読めない");
    return { width: edges[file.name] ?? 100, height: 100, close: () => {} };
  });
  URL.createObjectURL = () => "blob:example";
  URL.revokeObjectURL = () => {};
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => void (await new Promise((resolve) => setImmediate(resolve))));
function composer({ takesImages = true, inputs = [] as LocalInput[] } = {}) {
  const send = vi.fn<(text: string, images: readonly File[], onFailed: () => void) => void>();
  const view = (takes: boolean) => (
    <MessageComposer inputs={inputs} landed={new Set()} history={() => []} online busy={false} takesImages={takes} working={false} stopped={false} now={0} delayReason="local.message.delay.unknown" send={send} withdraw={(_id, _done, onWithdrawn) => onWithdrawn?.()} stop={null} stopState={null} resumable approvalPath={null} />
  );
  const { host, rerender } = render(view(takesImages));
  const box = host.querySelector("textarea")!;
  const give = async (type: "paste" | "drop", files: readonly File[], text = "") => {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { [type === "paste" ? "clipboardData" : "dataTransfer"]: { files, types: ["Files"], getData: () => text } });
    act(() => void box.dispatchEvent(event));
    await settle();
    return event.defaultPrevented;
  };
  const pick = async (files: readonly File[]) => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: files, configurable: true });
    act(() => void input.dispatchEvent(new Event("change", { bubbles: true })));
    await settle();
  };
  return {
    host,
    update: () => rerender(view(true)),
    box,
    send,
    give,
    pick,
    attached: () => [...host.querySelectorAll(".nd-attached-images img")].map((img) => img.getAttribute("title")),
    problems: () => [...host.querySelectorAll('[data-part="image-problems"] li')].map((li) => li.textContent),
  };
}

describe("画像を添える", () => {
  it("選ぶ・貼り付ける・ドラッグのどれでも欄の上に並び、外したものを除いて、文と一緒に送る", async () => {
    const view = composer();
    const [picked, pasted, dropped] = [imageOf("picked.png"), imageOf("pasted.png"), imageOf("dropped.webp", { type: "image/webp" })];
    await view.pick([picked]);
    expect(await view.give("paste", [pasted])).toBe(true);
    expect(await view.give("drop", [dropped])).toBe(true);
    expect(view.attached()).toEqual(["picked.png", "pasted.png", "dropped.webp"]);
    click(buttonNamed(view.host, "画像 1 を削除"));
    typeInto(view.box, "これを見て");
    click(buttonNamed(view.host, "送る"));
    expect(view.send.mock.calls[0]?.slice(0, 2)).toEqual(["これを見て", [pasted, dropped]]);
    expect([view.box.value, view.attached()]).toEqual(["", []]);
    // 送れなかったら、文も画像も欄へ戻す
    act(() => view.send.mock.calls[0]![2]());
    await settle();
    expect([view.box.value, view.attached()]).toEqual(["これを見て", ["pasted.png", "dropped.webp"]]);
  });

  it("文が無くても、画像だけで送れる", async () => {
    const view = composer();
    expect(buttonNamed(view.host, "送る")?.disabled).toBe(true);
    await view.give("paste", [imageOf("a.png")]);
    click(buttonNamed(view.host, "送る"));
    expect(view.send.mock.calls[0]?.[0]).toBe("");
  });

  it("文も一緒に写した貼り付けは、文の貼り付けに任せる", async () => {
    const view = composer();
    expect(await view.give("paste", [imageOf("cells.png")], "a\tb")).toBe(false);
    expect(view.attached()).toEqual([]);
  });

  it.each([
    ["対応しない種類", [imageOf("photo.heic", { type: "image/heic" })], "photo.heic: 送れるのは PNG・JPEG・GIF・WebP の画像です"],
    ["5 MB を超える画像", [imageOf("big.png", { bytes: 5 * MB + 1 })], "big.png: 1 枚 5 MB までです"],
    ["縦横 8,000 px を超える画像", [imageOf("wide.png")], "wide.png: 縦横 8000 px までです"],
    ["画像として読めないファイル", [imageOf("broken.png")], "broken.png: 画像として読めません"],
  ])("%sは、どの画像がなぜ送れないかを出して断り、ほかの画像は添える", async (_name, refused, reason) => {
    edges["wide.png"] = 8001;
    const view = composer();
    await view.pick([imageOf("ok.png", { bytes: 5 * MB }), ...refused]);
    expect(view.problems()).toEqual([reason]);
    expect(view.attached()).toEqual(["ok.png"]);
  });

  it("6 枚目と、合計 20 MB を超える画像を、理由を出して断る", async () => {
    const names = [1, 2, 3, 4, 5, 6].map((n) => `${n}.png`);
    const many = composer();
    await many.pick(names.slice(0, 4).map((name) => imageOf(name)));
    await many.give("paste", names.slice(4).map((name) => imageOf(name)));
    expect([many.attached(), many.problems()]).toEqual([names.slice(0, 5), ["6.png: 1 回に送れるのは 5 枚までです"]]);
    const heavy = composer();
    await heavy.pick(names.slice(0, 5).map((name) => imageOf(name, { bytes: 4.5 * MB })));
    expect([heavy.attached(), heavy.problems()]).toEqual([names.slice(0, 4), ["5.png: 画像の合計は 20 MB までです"]]);
  });

  it("画像を受け取れない nd ランタイムでは、文と画像を残して理由と次の一手を出し、更新されると送れる", async () => {
    const view = composer({ takesImages: false });
    typeInto(view.box, "この表を直して");
    await view.pick([imageOf("a.png")]);
    const notice = () => view.host.querySelector('[data-part="images-unsupported"]');
    expect(notice()?.textContent).toContain("PC の nd ランタイムが古いため、画像を受け取れません");
    expect([notice()?.querySelector("a")?.textContent, notice()?.querySelector("a")?.getAttribute("target")]).toEqual(["nd ランタイムを更新する", "_blank"]);
    const submit = () => act(() => void view.host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    submit();
    expect(view.send).not.toHaveBeenCalled();
    expect([view.attached(), view.box.value]).toEqual([["a.png"], "この表を直して"]);

    view.update();
    expect(notice()).toBeNull();
    expect(view.send).not.toHaveBeenCalled();
    submit();
    expect(view.send.mock.calls[0]?.slice(0, 2)).toEqual(["この表を直して", [expect.objectContaining({ name: "a.png" })]]);
  });
});

const AT = "2026-01-02T00:00:00.000Z";
const PATHS = ["/nd-relay/images/inp_0190a0b0-0000-7000-8000-000000000001/1.png", "/nd-relay/images/inp_0190a0b0-0000-7000-8000-000000000001/2.jpg"] as const;
const lines = PATHS.map((path, i) => `[画像 ${i + 1}] ${path}`).join("\n");
const sentUnit = (key: string, text: string): DisplayUnit => ({ kind: "human", key, at: AT, text, images: [], fromScreen: true, source: { lines: [] } });
const REF: ImageRef = { line: 3, path: [0], mediaType: "image/png", bytes: 2048 };
const readCall: DisplayUnit = {
  kind: "assistant",
  key: "a-1",
  at: AT,
  lastAt: AT,
  model: null,
  blocks: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: PATHS[0] }, result: { isError: false, parts: [{ type: "image", ref: REF }] }, resultAgentId: null }],
  source: { lines: [] },
};

describe("画像を添えた文の行", () => {
  it("パスの行を「画像 1」の印に替え、Claude が開いた画像だけを、押すと出す", async () => {
    const load = vi.fn<(ref: ImageRef) => Promise<Blob>>(async () => new Blob(["x"]));
    const { host } = render(
      <ReadImagesContext value={readImagesOf([readCall])}>
        <UnitView unit={sentUnit("u-1", `これを見て\n${lines}`)} images={{ load }} />
      </ReadImagesContext>,
    );
    const body = host.querySelector(".nd-unit-body")!;
    expect(body.textContent).toContain("これを見て");
    expect(body.textContent).toContain("画像 2");
    expect(body.textContent).not.toContain("/nd-relay");
    expect(buttonNamed(host, "画像 2")).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    click(buttonNamed(host, "画像 1"));
    await settle();
    expect(load).toHaveBeenCalledWith(REF);
    expect(body.querySelector("img")).not.toBeNull();
  });

  it("利用者が文の途中に書いた似た行は、文のまま残す", () => {
    expect(splitImageLines(`[画像 1] /etc/hosts\n${lines}\n続き`).paths).toEqual([]);
    expect(splitImageLines(`[画像 1] /etc/hosts\n${lines}`)).toEqual({ text: "[画像 1] /etc/hosts", paths: PATHS });
  });

  it("会話に載った文とは、文と画像の枚数で照らし、履歴にはパスを除いた文だけを入れる", () => {
    const input = (n: number, answers: string[], images: number) =>
      ({ input_id: `inp_${n}`, question_id: null, answers, state: "delivered", created_at: AT, ...(images === 0 ? {} : { images: Array.from({ length: images }, (_, i) => ({ image_id: `img_${n}${i}`, type: "image/png", bytes: 1 })) }) }) as unknown as LocalInput;
    const [plain, withImages, only] = [input(1, ["見て"], 0), input(2, ["見て"], 2), input(3, [], 2)];
    const units = [sentUnit("u-only", lines), sentUnit("u-images", `見て\n${lines}`), sentUnit("u-plain", "見て")];
    const { byUnit } = matchDelivered(units, [plain, withImages, only], false);
    expect([byUnit.get("u-only"), byUnit.get("u-images"), byUnit.get("u-plain")]).toEqual([only, withImages, plain]);
    expect(sentTexts(units, [plain, withImages, only], false)).toEqual(["見て"]);
  });
});
