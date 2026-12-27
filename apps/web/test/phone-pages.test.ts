// @vitest-environment node
import { describe, expect, it } from "vitest";
import { phonePageOf } from "../src/app/phone-pages.tsx";
import { DOCUMENTS_PAGE_STATE, MESSAGES_PAGE_STATE } from "../src/ui/panels.ts";

const WORKSPACE = { showList: true, side: "workspace" };

function pageAt(over: Partial<Parameters<typeof phonePageOf>[0]>, state: unknown = null, pathname = "/", search = "") {
  return phonePageOf({ paned: false, hasMessages: true, route: "R2", here: { pathname, search, hash: "", state, key: "k" }, ...over });
}

describe("狭い幅で、下端の帯から 1 つで開くページ", () => {
  it("履歴の状態から、リポジトリ・検索・文書の一覧・システムメッセージの履歴を選ぶ", () => {
    expect(pageAt({}, WORKSPACE)).toEqual({ kind: "workspace", searching: false });
    expect(pageAt({}, { ...WORKSPACE, search: true })).toEqual({ kind: "workspace", searching: true });
    expect(pageAt({}, DOCUMENTS_PAGE_STATE)).toEqual({ kind: "documents", url: null });
    expect(pageAt({}, MESSAGES_PAGE_STATE)).toEqual({ kind: "messages" });
  });

  it("文書の一覧の URL では一覧を、1 つの文書の URL では文書のページを出す", () => {
    const at = pageAt({ route: "R22" }, null, "/p/p1/docs");
    expect(at).toMatchObject({ kind: "documents", url: { projectId: "p1" } });
    expect(pageAt({ route: "R22" }, null, "/p/p1/docs", "?repo=r1&path=README.md")).toBeNull();
  });

  it("状態が無いか、横に並べる幅か、履歴のトグルが Off なら出さない", () => {
    expect(pageAt({})).toBeNull();
    expect(pageAt({ paned: true }, WORKSPACE)).toBeNull();
    expect(pageAt({ hasMessages: false }, MESSAGES_PAGE_STATE)).toBeNull();
  });

  it("会話のページでは、履歴の状態が残っていても出さない", () => {
    expect(pageAt({ route: "R17" }, WORKSPACE)).toBeNull();
  });
});
