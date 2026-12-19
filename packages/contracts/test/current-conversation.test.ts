import { describe, expect, it } from "vitest";
import { currentConversationOf } from "../src/rows/local.ts";

// セッションのコンテナの今の会話の決め方（docs/nd-factory/detail/local-conversation.md の「セッションの一覧」、#1462）

type Kind = "asking" | "working" | "waiting" | "ended";
const talk = (id: string, minute: number, kind: Kind | null) => ({ id, started_at: `2026-01-02T12:${String(minute).padStart(2, "0")}:00.000Z`, state: kind === null ? null : { kind } });
const idOf = (rows: readonly ReturnType<typeof talk>[]) => currentConversationOf(rows)?.id ?? null;

describe("currentConversationOf", () => {
  it("終わっていない会話のうち最も新しく始まったものにし、後から始まって終わった会話を選ばない", () => {
    expect(idOf([talk("live", 1, "working"), talk("trial", 5, "ended")])).toBe("live");
    expect(idOf([talk("old", 0, "waiting"), talk("live", 1, "asking"), talk("trial", 5, "ended")])).toBe("live");
  });

  it("すべて終わっていれば、最も新しく始まったものにする。会話が無ければ null", () => {
    expect(idOf([talk("first", 1, "ended"), talk("last", 5, "ended")])).toBe("last");
    expect(idOf([])).toBeNull();
  });

  it("状態の届いていない会話は、終わっていない方に数える", () => {
    expect(idOf([talk("unknown", 1, null), talk("trial", 5, "ended")])).toBe("unknown");
    expect(idOf([talk("unknown", 1, null), talk("live", 5, "working")])).toBe("live");
  });
});
