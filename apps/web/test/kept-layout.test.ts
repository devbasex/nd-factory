import { describe, expect, it } from "vitest";
import { forgetLayout, keepDocumentProject, keepHomes, keepLayout, keepSide, keepSizes, keptDocumentProject, keptHomes, keptLayout, keptSide, keptSizes, OLD_SIDE_KEY, PANEL_LAYOUT_KEY, PANEL_LAYOUT_VERSION } from "../src/screens/frame/kept-layout.ts";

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
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { [CHAT]: chat, later: { id: "later", contentComponent: "later" } } } }))).toBeNull();
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { progress: LAYOUT.panels.progress } } }))).toBeNull();
    // サイドバーの中身は、パネルとして配置に置かない
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { [CHAT]: chat, search: { id: "search", contentComponent: "search" } } } }))).toBeNull();
    // 名前の決まったペインでない組を持つ値も読まない
    const inGroup = (id: string) => ({ ...LAYOUT, grid: { ...LAYOUT.grid, root: { type: "branch", data: [{ type: "leaf", size: 1280, data: { id, views: [CHAT, "progress"], activeView: CHAT } }] } } });
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: inGroup("1") }))).toBeNull();
    expect(of(JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: inGroup("main") }))).not.toBeNull();
    expect(keptLayout(memoryStorage().storage, "desktop")).toBeNull();
  });

  it("チャットのタブは会話を指す id、ほかの種類は種類と同じ id のときだけ読む。前の版の 1 つだけの会話のパネル（id が chat）は読まない", () => {
    const of = (panels: Record<string, unknown>) => keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels } }) }).storage, "desktop");
    expect(of({ page: { id: "page", contentComponent: "page" } })).not.toBeNull();
    // 会話を閉じて承認待ちの詳細だけを開いた配置も、開き直せる
    expect(of({ "waiting:approval:a1": { id: "waiting:approval:a1", contentComponent: "waiting" } })).not.toBeNull();
    // 実行の詳細は、覚えた URL がその実行を指すときだけ残す
    const run = (to?: string) => of({ "run:ses_1/web/%235": { id: "run:ses_1/web/%235", contentComponent: "run", params: { to } } });
    expect(run("/m/mch_1/c/ses_1/sessions/s1?panel=run&repo=web&issue=5")).not.toBeNull();
    expect(run("/m/mch_1/c/ses_1/sessions/s1?panel=run&repo=web&issue=6")).toBeNull();
    expect(run()).toBeNull();
    // 受け入れテストの詳細も、覚えた URL がそのテストを指すときだけ残す
    const test = (to: string) => of({ "test:ses_1/acme%2Fweb/t-5": { id: "test:ses_1/acme%2Fweb/t-5", contentComponent: "test", params: { to } } });
    expect(test("/m/mch_1/c/ses_1/sessions/s1?panel=test&repo=acme%2Fweb&item=t-5")).not.toBeNull();
    expect(test("/m/mch_1/c/ses_1/sessions/s1?panel=test&repo=acme%2Fapi&item=t-5")).toBeNull();
    expect(of({ chat: { id: "chat", contentComponent: "chat" } })).toBeNull();
    expect(of({ [CHAT]: LAYOUT.panels[CHAT], "progress:2": { id: "progress:2", contentComponent: "progress" } })).toBeNull();
  });

  it("やめた 1 つだけの承認待ちのパネルだけを外し、ほかのタブ・ペイン・幅と、出現場所を引き継ぐ", () => {
    const leaf = (id: string, size: number, views: string[], activeView = views[0]) => ({ type: "leaf", size, data: { id, views, activeView } });
    const branch = (size: number, data: object[]) => ({ type: "branch", size, data });
    const of = (data: object[], ids: string[]) => {
      const panels = Object.fromEntries(ids.map((id) => [id, { id, contentComponent: id.startsWith("chat:") ? "chat" : id }]));
      const desktop = { ...LAYOUT, grid: { ...LAYOUT.grid, root: branch(700, data) }, panels, activeGroup: "main" };
      const { storage } = memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop, homes: { waiting: "sub" } }) });
      expect(keptHomes(storage)).toEqual({ waiting: "sub" });
      const layout = keptLayout(storage, "desktop");
      return layout === null ? null : { data: layout.grid.root.data as unknown, ids: Object.keys(layout.panels) };
    };
    // 会話と同じペインの選んでいたタブ
    expect(of([leaf("side", 270, ["side"]), leaf("main", 650, [CHAT, "waiting"], "waiting"), leaf("sub", 360, ["progress"])], ["side", CHAT, "waiting", "progress"])).toEqual({
      data: [leaf("side", 270, ["side"]), leaf("main", 650, [CHAT]), leaf("sub", 360, ["progress"])],
      ids: ["side", CHAT, "progress"],
    });
    // 1 つだけで置いていたペインは無くし、その幅をメインペインへ足す
    expect(of([leaf("side", 270, ["side"]), leaf("main", 650, [CHAT]), leaf("sub", 360, ["waiting"])], ["side", CHAT, "waiting"])?.data).toEqual([leaf("side", 270, ["side"]), leaf("main", 1010, [CHAT])]);
    // ターミナルペインに置いていたら、上のメインペインだけにする
    expect(of([leaf("side", 270, ["side"]), branch(1010, [leaf("main", 400, [CHAT]), leaf("terminal", 300, ["waiting"])])], ["side", CHAT, "waiting"])?.data).toEqual([leaf("side", 270, ["side"]), leaf("main", 1010, [CHAT])]);
    // 広げたターミナルペインに置いていたら、上の段のメインペインとサブペインを、サイドバーの右に横に並べる
    const row = branch(400, [leaf("main", 650, [CHAT]), leaf("sub", 360, ["progress"])]);
    expect(of([leaf("side", 270, ["side"]), branch(1010, [row, leaf("terminal", 300, ["waiting"])])], ["side", CHAT, "progress", "waiting"])?.data).toEqual([leaf("side", 270, ["side"]), leaf("main", 650, [CHAT]), leaf("sub", 360, ["progress"])]);
    // 上の段のサブペインに置いていたら、上の段をメインペインだけにする
    const half = branch(400, [leaf("main", 650, [CHAT]), leaf("sub", 360, ["waiting"])]);
    expect(of([leaf("side", 270, ["side"]), branch(1010, [half, leaf("terminal", 300, ["progress"])])], ["side", CHAT, "progress", "waiting"])?.data).toEqual([leaf("side", 270, ["side"]), branch(1010, [leaf("main", 400, [CHAT]), leaf("terminal", 300, ["progress"])])]);
    // 会話も文書も残らなければ、初めの配置にする
    expect(of([leaf("side", 270, ["side"]), leaf("main", 1010, ["waiting"])], ["side", "waiting"])).toBeNull();
  });

  // editor:ses_1 はセッションごとに 1 つだった版の id
  it.each(["editor:3", "editor:ses_1", "terminal:2"])("ファイルとターミナルのタブは覚えず、前の版が書いた配置からもそのタブだけを外す（%s）", (EDITOR) => {
    const leaf = (id: string, size: number, views: string[]) => ({ type: "leaf", size, data: { id, views, activeView: views.at(-1) } });
    const layoutOf = (data: object[], active: string) => ({
      ...LAYOUT,
      grid: { ...LAYOUT.grid, root: { type: "branch", size: 700, data }, maximizedNode: { location: [1] } },
      panels: { side: { id: "side", contentComponent: "side" }, [CHAT]: { id: CHAT, contentComponent: "chat" }, [EDITOR]: { id: EDITOR, contentComponent: EDITOR.split(":")[0] } },
      activeGroup: active,
    });
    const beside = layoutOf([leaf("side", 270, ["side"]), leaf("main", 1010, [CHAT, EDITOR])], "main");
    const alone = layoutOf([leaf("side", 270, ["side"]), leaf("main", 650, [CHAT]), leaf("sub", 360, [EDITOR])], "sub");
    const before = (desktop: object) => memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop }) }).storage;
    const written = (desktop: object) => {
      const { storage, values } = memoryStorage();
      keepLayout(storage, "desktop", desktop as never);
      expect(values.get(PANEL_LAYOUT_KEY)).not.toContain(EDITOR);
      return storage;
    };
    for (const storageOf of [before, written]) {
      const [kept, moved] = [keptLayout(storageOf(beside), "desktop")!, keptLayout(storageOf(alone), "desktop")!];
      expect(kept).toMatchObject({ activeGroup: "main", grid: { root: { data: [leaf("side", 270, ["side"]), leaf("main", 1010, [CHAT])] }, maximizedNode: { location: [1] } } });
      expect(Object.keys(kept.panels)).toEqual(["side", CHAT]);
      // エディターだけのペインはペインごと外し、選んでいたペインと最大化は持ち越さない
      expect(moved.grid.root.data).toEqual([leaf("side", 270, ["side"]), leaf("main", 1010, [CHAT])]);
      expect([moved.activeGroup, "maximizedNode" in moved.grid]).toEqual([undefined, false]);
    }
  });

  it("文書のパネルの先頭にあった文書の一覧だけを外し、同じペインの文書のタブと会話を引き継ぐ", () => {
    const DOCUMENT = "document:prj_1?doc=doc_1";
    const views = (...ids: string[]) => ({ type: "leaf", size: 1010, data: { id: "main", views: ids, activeView: "documents" } });
    const panels = {
      [CHAT]: { id: CHAT, contentComponent: "chat" },
      documents: { id: "documents", contentComponent: "documents", params: { to: "/p/prj_1/docs" } },
      [DOCUMENT]: { id: DOCUMENT, contentComponent: "document", params: { to: "/p/prj_1/docs?doc=doc_1" } },
    };
    const of = (root: object, held: object) => {
      const { storage } = memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, grid: { ...LAYOUT.grid, root: { type: "branch", size: 700, data: [root] } }, panels: held }, homes: { documents: "sub", document: "sub" } }) });
      // 動かしていた一覧の出現場所も使わない
      expect(keptHomes(storage)).toEqual({ document: "sub" });
      return keptLayout(storage, "desktop");
    };
    const layout = of(views(CHAT, "documents", DOCUMENT), panels)!;
    expect(Object.keys(layout.panels)).toEqual([CHAT, DOCUMENT]);
    expect(layout.grid.root.data).toEqual([{ type: "leaf", size: 1010, data: { id: "main", views: [CHAT, DOCUMENT], activeView: CHAT } }]);
    // 一覧だけの配置には、残すものが無い
    expect(of(views("documents"), { documents: panels.documents })).toBeNull();
  });

  it("文書の一覧で選んだプロジェクトは、ほかの値を書いても残し、ID なのでサインアウトで消す", () => {
    const { storage, values } = memoryStorage();
    expect(keptDocumentProject(storage)).toBeNull();
    keepDocumentProject(storage, "prj_1");
    keepLayout(storage, "desktop", LAYOUT);
    keepSide(storage, { open: true, width: 300, kind: "documents" });
    expect(keptDocumentProject(storage)).toBe("prj_1");
    forgetLayout(storage());
    expect(keptDocumentProject(storage)).toBeNull();
    expect(values.get(PANEL_LAYOUT_KEY)).not.toContain("prj_1");
    expect(keptSide(storage).kind).toBe("documents");
  });

  it("文書のタブは、id の指す文書の URL を持つときだけ読む。ほかの行き先の URL は読まない", () => {
    const of = (id: string, contentComponent: string, params?: unknown) => keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: { ...LAYOUT, panels: { [id]: { id, contentComponent, params } } } }) }).storage, "desktop");
    const id = "document:prj_1?doc=doc_1";
    expect(of(id, "document", { to: "/p/prj_1/docs?doc=doc_1&ref=commit:abc" })).not.toBeNull();
    expect(of(id, "document", { to: "/p/prj_1/docs?doc=doc_2" })).toBeNull();
    expect(of(id, "document", { to: "https://evil.example.com/p/prj_1/docs?doc=doc_1" })).toBeNull();
    expect(of(id, "document")).toBeNull();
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

  it("サインアウトでは、どちらの配置も消し、サイドバーの値だけを残す", () => {
    const { storage, values } = both();
    forgetLayout(storage());
    expect(JSON.parse(values.get(PANEL_LAYOUT_KEY)!)).toEqual({ version: PANEL_LAYOUT_VERSION, side: SIDE });
  });
});

describe("ペインの大きさと形を覚える", () => {
  it("ターミナルペインの形も同じ所に覚える。形を持たない前の値は、大きさをそのまま読む", () => {
    const { storage } = memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, desktop: LAYOUT, sizes: { sub: 420, terminal: 200 } }) });
    expect(keptSizes(storage)).toEqual({ sub: 420, terminal: 200 });
    expect(keptLayout(storage, "desktop")).toEqual(LAYOUT);
    keepSizes(storage, { sub: 420, terminal: 200, wide: true });
    keepLayout(storage, "desktop", LAYOUT);
    expect(keptSizes(storage)).toEqual({ sub: 420, terminal: 200, wide: true });
    forgetLayout(storage());
    expect(keptSizes(storage)).toEqual({});
    expect(keptSizes(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, sizes: { wide: "yes" } }) }).storage)).toEqual({});
  });

  it("配置を書いても残り、読めない欄は持たない。サインアウトで消える", () => {
    const { storage } = memoryStorage();
    keepSizes(storage, { sub: 420, terminal: 200 });
    keepLayout(storage, "desktop", LAYOUT);
    expect(keptSizes(storage)).toEqual({ sub: 420, terminal: 200 });
    forgetLayout(storage());
    expect(keptSizes(storage)).toEqual({});
    expect(keptSizes(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: PANEL_LAYOUT_VERSION, sizes: { sub: "wide", terminal: 200 } }) }).storage)).toEqual({ terminal: 200 });
  });
});

describe("動かした種類の出現場所を覚える", () => {
  const homesOf = (homes: unknown, version = PANEL_LAYOUT_VERSION) => keptHomes(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version, homes }) }).storage);

  it("配置を書いても、サインアウトでも残り、会話の ID は残さない", () => {
    const { storage, values } = memoryStorage();
    expect(keptHomes(storage)).toEqual({});
    keepHomes(storage, { chat: "sub", progress: "terminal" });
    keepLayout(storage, "desktop", LAYOUT);
    forgetLayout(storage());
    expect(keptHomes(storage)).toEqual({ chat: "sub", progress: "terminal" });
    expect(values.get(PANEL_LAYOUT_KEY)).not.toContain("mch_1");
  });

  it("知らない種類・動かせない種類・行き先にならないペインは、その行だけを捨てる", () => {
    expect(homesOf({ chat: "sub", later: "sub", session: "main", editor: "side", document: "left", settings: 1 })).toEqual({ chat: "sub" });
    for (const broken of [null, 1, "sub", []]) expect(homesOf(broken)).toEqual({});
    expect(homesOf({ chat: "sub" }, PANEL_LAYOUT_VERSION - 1)).toEqual({});
  });
});

// 前の版（4）は、名前の無い組を上下左右に分けられた（docs/nd-factory/panel-layout.md の「前の配置の移し方」）
describe("前の版の配置を、近いペインへ移す", () => {
  const OTHER = "chat:mch_1/dev-0/organizer-2";
  const leaf = (id: string, views: string[], size: number, over: object = {}) => ({ type: "leaf", size, data: { id, views, activeView: views[0] }, ...over });
  const branch = (size: number, ...data: object[]) => ({ type: "branch", size, data });
  type Shown = { form?: "desktop" | "tablet"; active?: string; version?: number };
  /** root を並べた前の版の配置を読んだ、ペインごとの名前・タブ・大きさ */
  const read = (root: object[], { form = "desktop", active = "2", version = 4 }: Shown = {}) => {
    const ids = [...new Set(JSON.stringify(root).match(/"(chat:[^"]+|side|session|search|progress|waiting|page|documents)"/g)!.map((id) => id.slice(1, -1)))];
    const panels = Object.fromEntries(ids.map((id) => [id, { id, contentComponent: id.startsWith("chat:") ? "chat" : id, minimumWidth: 464 }]));
    const kept = memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version, side: { open: true, width: 300, kind: "search" }, [form]: { grid: { root: branch(700, ...root), width: 1232, height: 700, orientation: "HORIZONTAL" }, panels, activeGroup: active } }) });
    const layout = keptLayout(kept.storage, form);
    return { ...kept, layout, panes: (layout?.grid.root.data as unknown as ReturnType<typeof leaf>[] | undefined)?.map(({ data, size }) => [data.id, data.views, size]) };
  };

  it("最後に見た会話のある組をメインペインに、その右をサブペインにし、サイドバーと右の組の幅を保つ", () => {
    const { storage, layout, panes } = read([leaf("1", ["side"], 300), leaf("2", [CHAT], 500), leaf("3", ["progress"], 432)]);
    expect(panes).toEqual([["side", ["side"], 300], ["main", [CHAT], 500], ["sub", ["progress"], 432]]);
    expect(layout!.activeGroup).toBe("main");
    // 種類ごとの下限は、ペインの下限に代わる
    expect(JSON.stringify(layout)).not.toContain("minimumWidth");
    expect(keptSizes(storage)).toEqual({ sub: 432 });
    expect(keptSide(storage)).toEqual({ open: true, width: 300, kind: "search" });
  });

  it("左・上・下の組はメインペインに、右に分けた組はどれもサブペインにまとめ、やめた承認待ちのパネルと文書の一覧は外す", () => {
    const root = [leaf("1", ["side"], 200), leaf("5", ["documents"], 200), branch(400, leaf("2", [CHAT], 350), leaf("4", ["progress"], 350)), leaf("3", [OTHER], 232), leaf("6", ["waiting"], 200)];
    expect(read(root).panes).toEqual([["side", ["side"], 200], ["main", [CHAT, "progress"], 800], ["sub", [OTHER], 232]]);
    // 右の会話を最後に見ていたら、そちらがメインペインになる
    expect(read(root, { active: "3" }).panes!.map(([, views]) => views)).toEqual([["side"], [OTHER, CHAT, "progress"]]);
  });

  it("会話が無ければいちばん左の組をメインペインにする。ほかへ動かしていたサイドバーの中身と、閉じて見えない組は外す", () => {
    const root = [leaf("1", ["side"], 200), leaf("2", ["session"], 200), leaf("3", ["page", "search"], 500), leaf("4", ["progress"], 332, { visible: false })];
    const { layout, panes } = read(root);
    expect(panes).toEqual([["side", ["side"], 200], ["main", ["page"], 1032]]);
    expect(Object.keys(layout!.panels)).toEqual(["side", "page"]);
  });

  it("640〜1023 px の配置は、1 つのペインのまま使う", () => {
    expect(read([leaf("1", ["side"], 300), leaf("2", [CHAT, "progress"], 932)], { form: "tablet" }).panes).toEqual([["side", ["side"], 300], ["main", [CHAT, "progress"], 932]]);
  });

  it("書いた後は今の版だけになる", () => {
    const { storage, values, layout } = read([leaf("1", ["side"], 300), leaf("2", [CHAT], 932)]);
    keepSide(storage, { open: false, width: 300, kind: "search" });
    expect(JSON.parse(values.get(PANEL_LAYOUT_KEY)!)).toMatchObject({ version: PANEL_LAYOUT_VERSION, desktop: { activeGroup: "main" } });
    expect(keptLayout(storage, "desktop")).toEqual(JSON.parse(JSON.stringify(layout)));
  });

  it("2 つ以上前の版・読めない値・会話も文書も無い値は、初めの配置にする（null）", () => {
    expect(read([leaf("1", ["side"], 300), leaf("2", [CHAT], 932)], { version: 3 }).layout).toBeNull();
    expect(read([leaf("1", ["side"], 300), leaf("2", ["progress"], 932)]).layout).toBeNull();
    expect(read([leaf("1", ["side"], 1232)]).layout).toBeNull();
    for (const desktop of [1, null, {}, { grid: {} }, { grid: { root: { type: "leaf" } }, panels: {} }]) {
      expect(keptLayout(memoryStorage({ [PANEL_LAYOUT_KEY]: JSON.stringify({ version: 4, desktop }) }).storage, "desktop")).toBeNull();
    }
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
