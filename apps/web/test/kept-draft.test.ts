// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { forgetKeptDrafts, hasKeptDraft, KEPT_DRAFT_KEY, keptDrafts } from "../src/screens/local/kept-draft.ts";

// 会話の書きかけの置き場（#1040）

beforeEach(() => window.sessionStorage.clear());

describe("keptDrafts", () => {
  it("会話ごとに分けて残し、null を書くと消す", () => {
    const a = keptDrafts(window.sessionStorage, "usr_example-a", "m/c/s-1");
    const b = keptDrafts(window.sessionStorage, "usr_example-a", "m/c/s-2");
    a.write("message", "一つ目");
    b.write("message", "二つ目");
    expect(keptDrafts(window.sessionStorage, "usr_example-a", "m/c/s-1").read("message")).toBe("一つ目");
    expect(b.read("message")).toBe("二つ目");
    a.write("message", null);
    expect(a.read("message")).toBeNull();
    b.write("message", null);
    expect(window.sessionStorage.getItem(KEPT_DRAFT_KEY)).toBeNull();
  });

  it("持ち主が替わったタブでは、前の人の書きかけを読まずに消す", () => {
    keptDrafts(window.sessionStorage, "usr_example-a", "m/c/s").write("message", "前の人");
    expect(keptDrafts(window.sessionStorage, "usr_example-b", "m/c/s").read("message")).toBeNull();
    expect(window.sessionStorage.getItem(KEPT_DRAFT_KEY)).toBeNull();
  });

  it("持ち主の分からない間は、何も残さない", () => {
    keptDrafts(window.sessionStorage, null, "m/c/s").write("message", "誰の");
    expect(window.sessionStorage.getItem(KEPT_DRAFT_KEY)).toBeNull();
  });

  it("サインアウトで消す", () => {
    keptDrafts(window.sessionStorage, "usr_example-a", "m/c/s").write("message", "残す");
    forgetKeptDrafts(window.sessionStorage);
    expect(keptDrafts(window.sessionStorage, "usr_example-a", "m/c/s").read("message")).toBeNull();
  });

  it("その人のその会話に書きかけが残っている間だけ、あると答える", () => {
    const has = (owner: string | null, conversation: string) => hasKeptDraft(window.sessionStorage, owner, conversation);
    const kept = keptDrafts(window.sessionStorage, "usr_example-a", "m/c/s-1");
    kept.write("message", "途中");
    expect(has("usr_example-a", "m/c/s-1")).toBe(true);
    expect(has("usr_example-a", "m/c/s")).toBe(false);
    expect(has("usr_example-b", "m/c/s-1")).toBe(false);
    expect(has(null, "m/c/s-1")).toBe(false);
    kept.write("message", null);
    expect(has("usr_example-a", "m/c/s-1")).toBe(false);
  });
});
