import { describe, expect, it } from "vitest";
import { CHAT_MIN_WIDTH, chatPanelId, editorPanelId, homeOf, isPanelOf, isSideKind, paneLimits, PANEL_KINDS, type PanelKindId, sessionOfPanel, SIDE_KINDS } from "../src/ui/panels.ts";
import { PANEL_WIDTH, SIDE_WIDTH } from "../src/ui/side-width.ts";
import tokens from "../src/ui/tokens.json" with { type: "json" };

describe("ペインの下限", () => {
  const activity = Number.parseInt(tokens.size.activity.$value, 10);
  const width = (id: Parameters<typeof paneLimits>[0], form: "desktop" | "tablet" = "desktop") => paneLimits(id, form).minimumWidth;

  it("サイドバー 200 px・メインペイン 464 px・サブペイン 280 px・ターミナルペインの高さ 120 px で、見た目の値と同じ", () => {
    expect([width("side"), width("main"), width("sub"), paneLimits("terminal", "desktop").minimumHeight]).toEqual([200, 464, 280, 120]);
    expect([tokens.size.chat.min.$value, tokens.size["panel-min"].$value, tokens.size.panel.$value]).toEqual([`${CHAT_MIN_WIDTH}px`, `${PANEL_WIDTH.min}px`, `${PANEL_WIDTH.default}px`]);
    expect(width("side")).toBe(SIDE_WIDTH.min);
  });

  it("3 つの列は、1024 px からアクティビティバーを除いた幅に並ぶ", () => {
    expect(width("side") + width("main") + width("sub")).toBeLessThanOrEqual(1024 - activity);
  });

  it("2 列の形の下限は、640 px からアクティビティバーを除いた幅に並ぶ", () => {
    expect(width("side", "tablet") + width("main", "tablet")).toBeLessThanOrEqual(640 - activity);
  });
});

describe("パネルの種類", () => {
  it("出現場所の初期値は、サイドバーの中身がサイドバー、進捗と実行の詳細がサブペイン、ほかはメインペイン。動かした種類だけが動かした先になる", () => {
    const at = (pane: string) => (Object.keys(PANEL_KINDS) as PanelKindId[]).filter((kind) => homeOf({}, kind) === pane);
    expect(at("side")).toEqual(["side", ...SIDE_KINDS]);
    expect(at("sub")).toEqual(["progress", "run"]);
    expect(at("main")).toEqual(["chat", "page", "document", "waiting", "editor", "settings", "help"]);
    expect([homeOf({ chat: "sub" }, "chat"), homeOf({ chat: "sub" }, "document")]).toEqual(["sub", "main"]);
  });

  it("サイドバーとその中身だけを、動かせない種類にする", () => {
    const fixed = (Object.keys(PANEL_KINDS) as PanelKindId[]).filter((kind) => !PANEL_KINDS[kind].movable);
    expect(fixed).toEqual(["side", ...SIDE_KINDS]);
  });

  it("設定のパネルは、640〜1023 px でも開ける種類にする", () => {
    expect(PANEL_KINDS.settings.widths).toEqual(["tablet", "desktop"]);
  });
});

describe("サイドバーの中身", () => {
  it("セッション・承認待ち・作業場所・検索の順に並べ、ほかの種類は含めない", () => {
    expect(SIDE_KINDS).toEqual(["session", "approvals", "workspace", "search", "documents"]);
    expect([isSideKind("workspace"), isSideKind("chat"), isSideKind("side"), isSideKind("terminal"), isSideKind(null)]).toEqual([true, false, false, false, false]);
  });
});

describe("チャットのタブの id", () => {
  it("セッションの会話ごとの id にし、id から同じ会話を引く。チャットのタブの id でなければ null", () => {
    const ids = { machine_id: "mch_1", container_id: "dev-0", session_id: "organizer-1" };
    expect(chatPanelId(ids)).toBe("chat:mch_1/dev-0/organizer-1");
    expect(sessionOfPanel(chatPanelId(ids))).toEqual(ids);
    expect(sessionOfPanel("page")).toBeNull();
    expect(sessionOfPanel("chat:mch_1/dev-0")).toBeNull();
  });

  it("チャットのタブは会話を指す id、文書のタブは文書を指す id、ほかの種類は種類と同じ id を正しい id とする", () => {
    expect(isPanelOf("chat", "chat:mch_1/dev-0/organizer-1")).toBe(true);
    expect(isPanelOf("chat", "chat")).toBe(false);
    expect(isPanelOf("page", "page")).toBe(true);
    expect(isPanelOf("documents", "documents")).toBe(true);
    expect(isPanelOf("document", "document:prj_1?doc=doc_1")).toBe(true);
    expect(isPanelOf("document", "document")).toBe(false);
    expect(isPanelOf("progress", "chat:mch_1/dev-0/organizer-1")).toBe(false);
    expect(isPanelOf("editor", editorPanelId({ container_id: "dev-0" }))).toBe(true);
    // フロント全体で 1 つだったときに覚えた配置も捨てない
    expect(isPanelOf("editor", "editor")).toBe(true);
    expect(isPanelOf("editor", "editor:mch_1/dev-0")).toBe(false);
  });
});
