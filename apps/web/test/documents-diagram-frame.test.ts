// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDiagramRenderer, type DiagramRenderer } from "../src/screens/documents/diagram-frame.ts";

// 図を描く時機（docs/nd-factory/detail/documents.md の「mermaid の図」）。枠の中の mermaid は動かさず、枠との受け渡しを見る

let visibility: DocumentVisibilityState;
let renderer: DiagramRenderer;

const frame = () => document.querySelector("iframe");
const settle = () => new Promise((resolve) => setImmediate(resolve));

function turn(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

// 枠からの知らせを届ける
async function reply(data: object) {
  window.dispatchEvent(new MessageEvent("message", { data, source: frame()?.contentWindow ?? null }));
  await settle();
}

function requests() {
  const target = frame()?.contentWindow;
  if (!target) throw new Error("枠が無い");
  return vi.spyOn(target, "postMessage").mockImplementation(() => {});
}

const DRAWN = { id: 1, svg: "<svg/>", width: 824, height: 960 };

beforeEach(() => {
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  renderer = createDiagramRenderer();
});

afterEach(() => {
  renderer.dispose();
  vi.restoreAllMocks();
});

describe("図を描く時機", () => {
  it("見えているタブでは、すぐに描く", async () => {
    const result = renderer.render("flowchart LR", false);
    await settle();
    const sent = requests();
    await reply({ ready: true });
    expect(sent).toHaveBeenCalledWith({ id: 1, source: "flowchart LR", dark: false }, "*");
    await reply(DRAWN);
    expect(await result).toEqual({ kind: "drawn", svg: "<svg/>", width: 824, height: 960 });
  });

  it("背面で開いたタブでは枠を作らず、前面にすると描く", async () => {
    visibility = "hidden";
    const result = renderer.render("flowchart LR", false);
    await settle();
    expect(frame()).toBeNull();

    turn("visible");
    await settle();
    requests();
    await reply({ ready: true });
    await reply(DRAWN);
    expect(await result).toMatchObject({ kind: "drawn", width: 824, height: 960 });
  });

  it("部品を読み込む間に背面へ回ると、前面に戻るまで描かせない", async () => {
    const result = renderer.render("flowchart LR", false);
    await settle();
    const sent = requests();
    turn("hidden");
    await reply({ ready: true });
    expect(sent).not.toHaveBeenCalled();

    turn("visible");
    await settle();
    expect(sent).toHaveBeenCalledTimes(1);
    await reply(DRAWN);
    expect(await result).toMatchObject({ kind: "drawn" });
  });

  it("背面のまま文書を閉じると、待つのをやめ、あとで前面にしても枠を作らない", async () => {
    visibility = "hidden";
    const result = renderer.render("flowchart LR", false);
    await settle();
    renderer.dispose();
    expect(await result).toEqual({ kind: "failed", reason: "unavailable" });
    turn("visible");
    await settle();
    expect(frame()).toBeNull();
  });
});
