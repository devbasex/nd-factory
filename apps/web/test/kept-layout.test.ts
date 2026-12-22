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
  panels: {
    "chat:mch_1/dev-0/organizer-1": { id: "chat:mch_1/dev-0/organizer-1", contentComponent: "chat", title: "acme の会話", params: { preview: true } },
    progress: { id: "progress", contentComponent: "progress", title: "進捗", params: { pin: "/m/mch_1/c/dev-0/sessions/organizer-1" } },
  },
};
const CHAT = "chat:mch_1/dev-0/organizer-1";

describe("パネルの配置を覚える", () => {
  it("覚えた配置を版とともに置き、読み直すと同じ組の木を返す。タブの題は覚えない", () => {
    const { storage, values } = memoryStorage();
    keepLayout(storage, LAYOUT);
    const kept = JSON.parse(values.get(PANEL_LAYOUT_KEY)!) as { version: number; desktop: typeof LAYOUT };
    expect(kept.version).toBe(PANEL_LAYOUT_VERSION);
    expect(JSON.stringify(kept)).not.toContain("acme の会話");
    expect(keptLayout(storage)).toEqual({ ...LAYOUT, panels: { [CHAT]: { id: CHAT, contentComponent: "chat", params: { preview: true } }, progress: { id: "progress", contentComponent: "progress", params: LAYOUT.panels.progress.params } } });
  });

  it("版が違う・読めない・知らない種類や会話の無い値は、初めの配置にする（null）", () => {
    const of = (value: string) => keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: value }).storage);
    const chat = LAYOUT.panels[CHAT];
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION + 1, desktop: LAYOUT }))).toBeNull();
    expect(of("{")).toBeNull();
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { [CHAT]: chat, terminal: { id: "terminal", contentComponent: "terminal" } } } }))).toBeNull();
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { progress: LAYOUT.panels.progress } } }))).toBeNull();
    expect(keptLayout(memoryStorage().storage)).toBeNull();
  });

  it("チャットのタブは会話を指す id、ほかの種類は種類と同じ id のときだけ読む。前の版の 1 つだけの会話のパネル（id が chat）は読まない", () => {
    const of = (panels: Record<string, unknown>) => keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels } }) }).storage);
    expect(of({ page: { id: "page", contentComponent: "page" } })).not.toBeNull();
    // 会話を閉じて問い合わせだけを開いた配置も、開き直せる
    expect(of({ waiting: { id: "waiting", contentComponent: "waiting" } })).not.toBeNull();
    expect(of({ chat: { id: "chat", contentComponent: "chat" } })).toBeNull();
    expect(of({ [CHAT]: LAYOUT.panels[CHAT], "progress:2": { id: "progress:2", contentComponent: "progress" } })).toBeNull();
  });

  it("文書のパネルは、id の指す文書の URL を持つときだけ読む。ほかの行き先の URL は読まない", () => {
    const of = (id: string, contentComponent: string, params?: unknown) => keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { [id]: { id, contentComponent, params } } } }) }).storage);
    const id = "document:prj_1?doc=doc_1";
    expect(of(id, "document", { to: "/p/prj_1/docs?doc=doc_1&ref=commit:abc" })).not.toBeNull();
    expect(of("documents", "documents", { to: "/p/prj_1/docs" })).not.toBeNull();
    expect(of(id, "document", { to: "/p/prj_1/docs?doc=doc_2" })).toBeNull();
    expect(of(id, "document", { to: "https://evil.example.com/p/prj_1/docs?doc=doc_1" })).toBeNull();
    expect(of(id, "document")).toBeNull();
    expect(of("documents", "documents", { to: "/me" })).toBeNull();
  });

  it("消すと、次は初めの配置になる", () => {
    const { storage } = memoryStorage();
    keepLayout(storage, LAYOUT);
    forgetLayout(storage());
    expect(keptLayout(storage)).toBeNull();
  });
});
