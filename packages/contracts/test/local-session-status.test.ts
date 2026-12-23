import { describe, expect, it } from "vitest";
import { contextUsage, LOCAL_STATUS_MAX_BYTES, LOCAL_STATUS_STALE_SECONDS, parseLocalSessionStatus } from "../src/local-session-status.ts";

// 全項目の見本（作り物の値だけ）
const FULL = {
  schema: 1,
  updated_at: "2026-11-17T03:04:05.123Z",
  model: { id: "claude-sonnet-5-5", display_name: "Sonnet 5.5" },
  effort: "high",
  context: { used_tokens: 85000, used_percentage: 42.5, window_size: 200000 },
  usd_metered: 1.25,
  rate_limits: { five_hour_used_percentage: 10, seven_day_used_percentage: 20 },
  claude_code_version: "2.1.0",
  workspace: { repository: "acme-app", branch: "feature/x", commit: "4e1c9a7" },
  account_label: "acme-dev",
};

describe("parseLocalSessionStatus", () => {
  it("全項目の見本が同じ値で読める", () => {
    expect(parseLocalSessionStatus(FULL)).toEqual(FULL);
  });

  it("schema だけの見本も通る", () => {
    expect(parseLocalSessionStatus({ schema: 1 })).toEqual({ schema: 1 });
  });

  it("文字列が上限ちょうどなら残る", () => {
    const status = { schema: 1, effort: "e".repeat(32), account_label: "a".repeat(64), model: { id: "m".repeat(128) }, workspace: { branch: "b".repeat(256) } };
    expect(parseLocalSessionStatus(status)).toEqual(status);
  });

  it("使用率が 0 と 100 で残る。rate_limits は片方だけでもよい", () => {
    expect(parseLocalSessionStatus({ schema: 1, context: { used_percentage: 0 }, rate_limits: { five_hour_used_percentage: 100 } })).toEqual({
      schema: 1,
      context: { used_percentage: 0 },
      rate_limits: { five_hour_used_percentage: 100 },
    });
  });

  it.each([[{ schema: 2 }], [[]], [null], ["x"], [{}]])("schema が 1 でないか物でない値は null: %j", (value) => {
    expect(parseLocalSessionStatus(value)).toBeNull();
  });

  it("知らない項目は落とす", () => {
    expect(parseLocalSessionStatus({ ...FULL, extra: "x", model: { id: "m", unknown: 1 } })).toEqual({ ...FULL, model: { id: "m" } });
  });

  it("前の nd ランタイムが送る API 換算の額（cost_usd）は、従量の費用と読まずに落とす（#884）", () => {
    expect(parseLocalSessionStatus({ schema: 1, effort: "high", cost_usd: 1.25 })).toEqual({ schema: 1, effort: "high" });
  });

  it("数でない使用率と上限を超えた文字列は、その項目だけ落ちてほかは残る", () => {
    const parsed = parseLocalSessionStatus({ ...FULL, context: { used_percentage: "x", window_size: 200000 }, effort: "e".repeat(33), usd_metered: -1 });
    expect(parsed).toEqual({
      schema: 1,
      updated_at: FULL.updated_at,
      model: FULL.model,
      context: { window_size: 200000 },
      rate_limits: FULL.rate_limits,
      claude_code_version: FULL.claude_code_version,
      workspace: FULL.workspace,
      account_label: FULL.account_label,
    });
  });

  it.each([-1, 1.5, "252000", null])("数えられない token の量 %j は、その項目だけ落ちる", (used_tokens) => {
    expect(parseLocalSessionStatus({ schema: 1, context: { used_tokens, window_size: 200000 } })).toEqual({ schema: 1, context: { window_size: 200000 } });
  });

  it("16 進でないコミットは、その項目だけ落ちる", () => {
    expect(parseLocalSessionStatus({ schema: 1, workspace: { branch: "main", commit: "HEAD~1" } })).toEqual({ schema: 1, workspace: { branch: "main" } });
    expect(parseLocalSessionStatus({ schema: 1, workspace: { commit: "a".repeat(41) } })).toEqual({ schema: 1 });
  });

  it("項目が 1 つも残らない入れ物は落ちる", () => {
    expect(parseLocalSessionStatus({ schema: 1, model: { id: 3 }, workspace: "x" })).toEqual({ schema: 1 });
  });

  it("メールアドレスの形の account_label は形の検査では落とさない", () => {
    expect(parseLocalSessionStatus({ schema: 1, account_label: "ops@example.com" })).toEqual({ schema: 1, account_label: "ops@example.com" });
  });

  it("値を書き換えない（丸めない）", () => {
    expect(parseLocalSessionStatus({ schema: 1, usd_metered: 0.123456789 })?.usd_metered).toBe(0.123456789);
  });

  it("上限の定数", () => {
    expect(LOCAL_STATUS_MAX_BYTES).toBe(4096);
    expect(LOCAL_STATUS_STALE_SECONDS).toBe(300);
  });
});

describe("contextUsage", () => {
  it.each([
    [0, "0"],
    [999, "999"],
    [1_000, "1k"],
    [252_999, "252k"],
    [999_999, "999k"],
    [1_000_000, "1.0M"],
    [1_299_999, "1.2M"],
    [9_999_999, "9.9M"],
    [42_999_999, "42M"],
  ])("token の量 %d は %s と出す", (used_tokens, text) => {
    expect(contextUsage({ used_tokens })).toEqual({ text, level: "plain" });
  });

  it("届いた量を使い、使用率からは逆算しない。注意と警告は使用率で分ける", () => {
    expect(contextUsage({ used_tokens: 252_000, used_percentage: 80, window_size: 400_000 })).toEqual({ text: "252k", level: "note" });
  });

  it("量が届かなければ、使用率とウィンドウの大きさから逆算する", () => {
    expect(contextUsage({ used_percentage: 63, window_size: 400_000 })).toEqual({ text: "252k", level: "plain" });
  });

  // 作り物のしきい値。値は NDF が決める
  it.each([
    [119_999, "119k / 150k", "plain"],
    [120_000, "120k / 150k", "note"],
    [149_999, "149k / 150k", "note"],
    [150_000, "150k / 150k", "reached"],
  ])("NDF のしきい値が届いていれば、%d は使用率が低くても %s・%s", (used_tokens, text, level) => {
    expect(contextUsage({ used_tokens, used_percentage: 12, decide_from: 120_000, limit: 150_000 })).toEqual({ text, level });
  });

  it("運用上限に届かなくても、使用率の警告は残す", () => {
    expect(contextUsage({ used_tokens: 190_000, used_percentage: 95, decide_from: 400_000, limit: 450_000 })?.level).toBe("warn");
  });

  it.each([undefined, {}, { used_percentage: 63 }, { window_size: 400_000 }, { used_percentage: 101, window_size: 400_000 }])("量が分からない %j は null", (context) => {
    expect(contextUsage(context)).toBeNull();
  });
});
