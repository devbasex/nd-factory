import { describe, expect, it } from "vitest";
import { forgetLayout, keepLayout, keptLayout, PANEL_LAYOUT_KEY, PANEL_LAYOUT_VERSION } from "../src/screens/frame/kept-layout.ts";

// パネルの配置を覚える所（docs/nd-factory/panel-layout.md の「配置を覚える所」）
function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    storage: () => ({
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    }),
  };
}

const LAYOUT = {
  grid: { root: { type: "branch" as const, data: [] }, width: 1280, height: 700, orientation: "HORIZONTAL" as never },
  panels: { chat: { id: "chat", contentComponent: "chat", title: "acme の会話" }, side: { id: "side", contentComponent: "side", title: "補助パネル" } },
};

describe("パネルの配置を覚える", () => {
  it("覚えた配置を版とともに置き、読み直すと同じ組の木を返す。タブの題は覚えない", () => {
    const { storage, values } = memoryStorage();
    keepLayout(storage, LAYOUT);
    const kept = JSON.parse(values.get(PANEL_LAYOUT_KEY)!) as { version: number; desktop: typeof LAYOUT };
    expect(kept.version).toBe(PANEL_LAYOUT_VERSION);
    expect(JSON.stringify(kept)).not.toContain("acme の会話");
    expect(keptLayout(storage)).toEqual({ ...LAYOUT, panels: { chat: { id: "chat", contentComponent: "chat" }, side: { id: "side", contentComponent: "side" } } });
  });

  it("版が違う・読めない・知らない種類や会話の無い値は、初めの配置にする（null）", () => {
    const of = (value: string) => keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: value }).storage);
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION + 1, desktop: LAYOUT }))).toBeNull();
    expect(of("{")).toBeNull();
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { chat: LAYOUT.panels.chat, terminal: { id: "terminal" } } } }))).toBeNull();
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { side: LAYOUT.panels.side } } }))).toBeNull();
    expect(keptLayout(memoryStorage().storage)).toBeNull();
  });

  it("消すと、次は初めの配置になる", () => {
    const { storage } = memoryStorage();
    keepLayout(storage, LAYOUT);
    forgetLayout(storage());
    expect(keptLayout(storage)).toBeNull();
  });
});
