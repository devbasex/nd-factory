import { describe, expect, it } from "vitest";
import { forgetLayout, keepLayout, keepSide, keptLayout, keptSide, OLD_SIDE_KEY, PANEL_LAYOUT_KEY, PANEL_LAYOUT_VERSION } from "../src/screens/frame/kept-layout.ts";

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
    keepLayout(storage, "desktop", LAYOUT);
    const kept = JSON.parse(values.get(PANEL_LAYOUT_KEY)!) as { version: number; desktop: typeof LAYOUT };
    expect(kept.version).toBe(PANEL_LAYOUT_VERSION);
    expect(JSON.stringify(kept)).not.toContain("acme の会話");
    expect(keptLayout(storage, "desktop")).toEqual({ ...LAYOUT, panels: { [CHAT]: { id: CHAT, contentComponent: "chat", params: { preview: true } }, progress: { id: "progress", contentComponent: "progress", params: LAYOUT.panels.progress.params } } });
  });

  it("版が違う・読めない・知らない種類や会話の無い値は、初めの配置にする（null）", () => {
    const of = (value: string) => keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: value }).storage, "desktop");
    const chat = LAYOUT.panels[CHAT];
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION + 1, desktop: LAYOUT }))).toBeNull();
    expect(of("{")).toBeNull();
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { [CHAT]: chat, terminal: { id: "terminal", contentComponent: "terminal" } } } }))).toBeNull();
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { progress: LAYOUT.panels.progress } } }))).toBeNull();
    // サイドバーの中身を動かした前の配置も読む（そのタブは、配置を開くときに外す）
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { [CHAT]: chat, search: { id: "search", contentComponent: "search" } } } }))).not.toBeNull();
    expect(keptLayout(memoryStorage().storage, "desktop")).toBeNull();
  });

  it("チャットのタブは会話を指す id、ほかの種類は種類と同じ id のときだけ読む。前の版の 1 つだけの会話のパネル（id が chat）は読まない", () => {
    const of = (panels: Record<string, unknown>) => keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels } }) }).storage, "desktop");
    expect(of({ page: { id: "page", contentComponent: "page" } })).not.toBeNull();
    // 会話を閉じて問い合わせだけを開いた配置も、開き直せる
    expect(of({ waiting: { id: "waiting", contentComponent: "waiting" } })).not.toBeNull();
    expect(of({ chat: { id: "chat", contentComponent: "chat" } })).toBeNull();
    expect(of({ [CHAT]: LAYOUT.panels[CHAT], "progress:2": { id: "progress:2", contentComponent: "progress" } })).toBeNull();
  });

  it("文書のパネルは、id の指す文書の URL を持つときだけ読む。ほかの行き先の URL は読まない", () => {
    const of = (id: string, contentComponent: string, params?: unknown) => keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { [id]: { id, contentComponent, params } } } }) }).storage, "desktop");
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
    keepLayout(storage, "desktop", LAYOUT);
    forgetLayout(storage());
    expect(keptLayout(storage, "desktop")).toBeNull();
  });
});

describe("1024 px 以上と 640〜1023 px の配置を分けて覚える", () => {
  const PAGE = { ...LAYOUT, panels: { page: { id: "page", contentComponent: "page" } } };
  const SIDE = { open: false, width: 320, kind: "workspace" as const };
  const both = () => {
    const kept = memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: PAGE, side: SIDE }) });
    keepLayout(kept.storage, "tablet", LAYOUT);
    return kept;
  };

  it("前からある 1024 px 以上の配置とサイドバーの値を失わずに、640〜1023 px の配置を足す", () => {
    const { storage } = both();
    expect(keptLayout(storage, "desktop")).toEqual(PAGE);
    expect(Object.keys(keptLayout(storage, "tablet")!.panels)).toEqual([CHAT, "progress"]);
    expect(keptSide(storage)).toEqual(SIDE);
  });

  it("640〜1023 px の配置をまだ覚えていなければ、1024 px 以上の配置を使わず初めの配置にする（null）", () => {
    const { storage } = memoryStorage();
    keepLayout(storage, "desktop", LAYOUT);
    expect(keptLayout(storage, "tablet")).toBeNull();
  });

  it("1024 px 以上の配置かサイドバーを書いても、640〜1023 px の配置を失わない", () => {
    const { storage } = both();
    const before = keptLayout(storage, "tablet");
    keepLayout(storage, "desktop", LAYOUT);
    keepSide(storage, { ...SIDE, open: true });
    expect(keptLayout(storage, "tablet")).toEqual(before);
  });

  it("初めの配置に戻すと、その形の配置だけを消す", () => {
    const { storage } = both();
    forgetLayout(storage(), "tablet");
    expect(keptLayout(storage, "tablet")).toBeNull();
    expect(keptLayout(storage, "desktop")).toEqual(PAGE);
    expect(keptSide(storage)).toEqual(SIDE);
  });

  it("サインアウト（形を渡さない）では、どちらの配置も消し、サイドバーの値だけを残す", () => {
    const { storage, values } = both();
    forgetLayout(storage());
    expect(JSON.parse(values.get(PANEL_LAYOUT_KEY)!)).toEqual({ version: PANEL_LAYOUT_VERSION, side: SIDE });
  });
});

describe("サイドバーの開閉・幅・選んだ中身を、配置と同じ値に覚える", () => {
  const INITIAL = { open: true, width: 270, kind: "session" as const };
  const OLD = JSON.stringify({ open: false, width: 320 });
  const kept = (value: object) => JSON.stringify({ version: PANEL_LAYOUT_VERSION, ...value });

  it("前のキーの値を引き継ぎ、配置を書いたときに同じ値へ移して前のキーを消す", () => {
    const { storage, values } = memoryStorage({ [OLD_SIDE_KEY]: OLD });
    expect(keptSide(storage)).toEqual({ open: false, width: 320, kind: "session" });
    keepLayout(storage, "desktop", LAYOUT);
    expect([...values.keys()]).toEqual([PANEL_LAYOUT_KEY]);
    expect(JSON.parse(values.get(PANEL_LAYOUT_KEY)!)).toMatchObject({ side: { open: false, width: 320 } });
    expect(keptSide(storage)).toEqual({ open: false, width: 320, kind: "session" });
  });

  it("前からある配置（side の無い値）を、サイドバーを変えても失わない", () => {
    const { storage } = memoryStorage({ [PANEL_LAYOUT_KEY]: kept({ desktop: LAYOUT }), [OLD_SIDE_KEY]: OLD });
    keepSide(storage, { open: true, width: 400, kind: "session" });
    expect(keptLayout(storage, "desktop")).toEqual(LAYOUT);
    expect(keptSide(storage)).toEqual({ open: true, width: 400, kind: "session" });
  });

  it("新しい所に書けなければ、前のキーを残す", () => {
    const { storage, values } = memoryStorage({ [OLD_SIDE_KEY]: OLD });
    const full = () => ({
      ...storage(),
      setItem: () => {
        throw new Error("書けない");
      },
    });
    keepSide(full, INITIAL);
    expect(values.get(OLD_SIDE_KEY)).toBe(OLD);
  });

  it("新しい所の値を、前のキーより先に読む。版が違っても開閉と幅は読む", () => {
    const side = { open: true, width: 400, kind: "session" as const };
    expect(keptSide(memoryStorage({ [PANEL_LAYOUT_KEY]: kept({ side }), [OLD_SIDE_KEY]: OLD }).storage)).toEqual(side);
    expect(keptSide(memoryStorage({ [PANEL_LAYOUT_KEY]: kept({ version: PANEL_LAYOUT_VERSION + 1, side }) }).storage)).toEqual(side);
  });

  it.each([PANEL_LAYOUT_KEY, OLD_SIDE_KEY])("%s の無い・壊れた・読めない値は、開いた既定の幅にする", (key) => {
    const wrong = { open: "no", width: "1", kind: 1 };
    for (const value of ["{", "null", "1", "[]", JSON.stringify(wrong), kept({ side: wrong }), kept({ side: null })]) {
      expect(keptSide(memoryStorage({ [key]: value }).storage), value).toEqual(INITIAL);
    }
    expect(keptSide(memoryStorage().storage)).toEqual(INITIAL);
    expect(
      keptSide(() => {
        throw new Error("使えない");
      }),
    ).toEqual(INITIAL);
  });

  it("範囲の外の幅は、下限と上限に収める", () => {
    const widthOf = (width: number) => keptSide(memoryStorage({ [PANEL_LAYOUT_KEY]: kept({ side: { open: false, width } }) }).storage);
    expect([widthOf(1), widthOf(9999)]).toEqual([
      { open: false, width: 200, kind: "session" },
      { open: false, width: 480, kind: "session" },
    ]);
  });

  it("選んだ中身を覚えて読み直す。無い・知らない・サイドバーに出さない種類は、セッションにする", () => {
    const { storage } = memoryStorage();
    keepSide(storage, { open: false, width: 320, kind: "search" });
    expect(keptSide(storage)).toEqual({ open: false, width: 320, kind: "search" });
    const kindOf = (kind?: unknown) => keptSide(memoryStorage({ [PANEL_LAYOUT_KEY]: kept({ side: { open: false, width: 320, kind } }) }).storage);
    for (const kind of [undefined, null, "terminal", "progress", "toString"]) expect(kindOf(kind), String(kind)).toEqual({ open: false, width: 320, kind: "session" });
  });

  it("配置を消しても、開閉・幅・選んだ中身は残る", () => {
    const { storage, values } = memoryStorage();
    keepLayout(storage, "desktop", LAYOUT);
    keepSide(storage, { open: false, width: 320, kind: "workspace" });
    forgetLayout(storage());
    expect(keptLayout(storage, "desktop")).toBeNull();
    expect(keptSide(storage)).toEqual({ open: false, width: 320, kind: "workspace" });
    expect(values.get(PANEL_LAYOUT_KEY)).not.toContain("mch_1");
  });
});
