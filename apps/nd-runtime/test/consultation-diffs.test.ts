import type { ConsultationDiff } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { createDiffSender } from "../src/consultation-diffs.ts";

// 相談の、push していない差分の送り手（work-repository.md の「書く前の差分」）

const DIFF: ConsultationDiff = { commit: "a".repeat(40), base: null, behind: false, complete: true, files: [{ path: "support/theme.md", change: "added", patch: "@@ -0,0 +1 @@\n+# 問い合わせ\n" }] };

describe("相談の差分の送り手", () => {
  it("変わった差分だけを送り、送り終えたら同じ差分は送らない。差分が無くなったことも送る", () => {
    const sender = createDiffSender();
    expect(sender.update("ses_1", DIFF)).toBe(true);
    expect(sender.update("ses_1", DIFF)).toBe(false);
    const first = sender.next();
    expect(first).toEqual({ session_id: "ses_1", diff: DIFF });
    sender.sent(first!);
    expect(sender.next()).toBeNull();
    // AI が次のコミットを足した
    expect(sender.update("ses_1", { ...DIFF, commit: "b".repeat(40) })).toBe(true);
    expect(sender.next()?.diff?.commit).toBe("b".repeat(40));
    // push して差分が無くなった
    sender.update("ses_1", null);
    expect(sender.next()).toEqual({ session_id: "ses_1", diff: null });
  });

  it("無くなったセッションの控えを捨てる", () => {
    const sender = createDiffSender();
    sender.update("ses_1", DIFF);
    sender.keep(new Set(["ses_2"]));
    expect(sender.next()).toBeNull();
  });
});
