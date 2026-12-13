// @vitest-environment jsdom
import { createElement } from "react";
import { LOCAL_STATUS_STALE_SECONDS, type LocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { afterEach, describe, expect, it } from "vitest";
import { statusCells, statusHints } from "../src/screens/local/session-status.ts";
import { SessionStatusBar, SessionStatusHint } from "../src/screens/local/session-status-view.tsx";
import { NOW, render, unmountAll } from "./support/render.tsx";

// 手元の会話の status の並べ方・しきい値・古さ（#399 の受け入れ条件 12、設計書の決定 22）

const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const STALE_MS = LOCAL_STATUS_STALE_SECONDS * 1000;

const full = (over: Partial<LocalSessionStatus> = {}): LocalSessionStatus => ({
  schema: 1,
  updated_at: ago(60_000),
  model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
  effort: "high",
  context: { used_percentage: 42.9, window_size: 200000 },
  cost_usd: 1.837,
  rate_limits: { five_hour_used_percentage: 86.2, seven_day_used_percentage: 41 },
  claude_code_version: "2.1.0",
  workspace: { repository: "acme-app", branch: "main" },
  account_label: "acme-dev",
  ...over,
});
const contextOnly = (used: number): LocalSessionStatus => ({ schema: 1, updated_at: ago(0), context: { used_percentage: used } });
const limits = (five: number, seven: number, over: Partial<LocalSessionStatus> = {}): LocalSessionStatus =>
  full({ rate_limits: { five_hour_used_percentage: five, seven_day_used_percentage: seven }, ...over });
const brief = (cells: readonly { id: string; text: string; tone: string }[]) => cells.map((c) => `${c.id}:${c.text}:${c.tone}`);

afterEach(unmountAll);

describe("statusCells", () => {
  it("全部の項目を、statusline の並びで出す", () => {
    const { cells, stale } = statusCells(full(), NOW);
    expect(brief(cells)).toEqual([
      "model:Opus 5.5:plain",
      "effort:high:plain",
      "context:42:plain",
      "cost:1.837:plain",
      "limit_5h:86:note",
      "limit_7d:41:plain",
      `updated:${ago(60_000)}:plain`,
      "workspace:acme-app・main:plain",
      "version:2.1.0:plain",
      "account:acme-dev:plain",
    ]);
    expect(stale).toBe(false);
  });

  it.each([
    [79.9, "79", "plain"],
    [80, "80", "note"],
    [94.9, "94", "note"],
    [95, "95", "warn"],
    [100, "100", "warn"],
  ])("使用率 %d は %s と出し、調子は %s", (used, text, tone) => {
    expect(statusCells(contextOnly(used), NOW).cells[0]).toEqual({ id: "context", text, tone });
    expect(statusCells(limits(used, used), NOW).cells.filter((c) => c.id.startsWith("limit"))).toEqual([
      { id: "limit_5h", text, tone },
      { id: "limit_7d", text, tone },
    ]);
  });

  it("ちょうど 5 分では古くなく、1 ミリ秒過ぎると古い。updated_at が無ければ古い", () => {
    expect(statusCells(full({ updated_at: ago(STALE_MS) }), NOW).stale).toBe(false);
    expect(statusCells(full({ updated_at: ago(STALE_MS + 1) }), NOW).stale).toBe(true);
    const { updated_at: _omitted, ...rest } = full();
    const without = statusCells(rest, NOW);
    expect(without.stale).toBe(true);
    expect(without.cells.map((c) => c.id)).not.toContain("updated");
  });

  it("欠けた項目と範囲の外の使用率と空の文字は出さず、ほかの項目は残す", () => {
    expect(brief(statusCells({ schema: 1, updated_at: ago(0), effort: "high" }, NOW).cells)).toEqual(["effort:high:plain", `updated:${ago(0)}:plain`]);
    expect(statusCells(contextOnly(101), NOW).cells.map((c) => c.id)).toEqual(["updated"]);
    expect(statusCells(limits(-1, 100.1, { cost_usd: -1, effort: "" }), NOW).cells.map((c) => c.id)).toEqual(["model", "context", "updated", "workspace", "version", "account"]);
    expect(statusCells(full({ workspace: { branch: "main" } }), NOW).cells.find((c) => c.id === "workspace")?.text).toBe("main");
  });

  it("status が無ければ空", () => {
    expect(statusCells(null, NOW)).toEqual({ cells: [], stale: false });
  });
});

describe("statusHints", () => {
  it("コンテキストの使用率は常に出し、利用上限は 80% 以上のときだけ高い方を出す", () => {
    expect(brief(statusHints(limits(79.9, 79.9), NOW))).toEqual(["context:42:plain"]);
    expect(brief(statusHints(limits(80, 41), NOW))).toEqual(["context:42:plain", "limit_5h:80:note"]);
    expect(brief(statusHints(limits(81, 96), NOW))).toEqual(["context:42:plain", "limit_7d:96:warn"]);
    // 切り捨てると同じ数でも、元の値の高い方を選ぶ
    expect(brief(statusHints(limits(85.1, 85.9), NOW))).toEqual(["context:42:plain", "limit_7d:85:note"]);
  });

  it("5 時間と 7 日が同じ値なら 5 時間を出す", () => {
    expect(brief(statusHints(limits(90, 90), NOW))).toEqual(["context:42:plain", "limit_5h:90:note"]);
  });

  it("範囲の外の利用上限は比べない", () => {
    expect(brief(statusHints(limits(85, 101), NOW))).toEqual(["context:42:plain", "limit_5h:85:note"]);
  });

  it("古い値では色を付けない。status が無ければ空", () => {
    expect(brief(statusHints(limits(96, 41, { updated_at: ago(STALE_MS + 1), context: { used_percentage: 85 } }), NOW))).toEqual(["context:85:plain", "limit_5h:96:plain"]);
    expect(statusHints(null, NOW)).toEqual([]);
  });
});

describe("SessionStatusBar", () => {
  const bar = (status: LocalSessionStatus | null) => render(createElement(SessionStatusBar, { status, now: NOW })).host;

  it("見出しの値を並びの順に文字で出し、注意と警告も文字で分かり、版とアカウントは「詳しく」に入る", () => {
    const host = bar(full({ context: { used_percentage: 96 } }));
    expect([...host.querySelectorAll("[data-cell]")].map((e) => e.textContent)).toEqual([
      "Opus 5.5",
      "effort high",
      "▲コンテキスト 96%（警告）",
      "$1.84",
      "▲5 時間 86%（注意）",
      "7 日 41%",
      "1 分前に更新",
    ]);
    expect(host.querySelector("details summary")?.textContent).toBe("詳しく");
    expect(host.querySelector("details")?.textContent).toContain("Claude Code 2.1.0・アカウント acme-dev");
    expect(host.querySelector("[data-stale]")?.getAttribute("data-stale")).toBe("false");
  });

  it("5 分を過ぎた値は弱めて「6 分前の値」を添える。時刻が無ければ「古い値」と出す", () => {
    const host = bar(full({ updated_at: ago(6 * 60_000) }));
    expect(host.querySelector('[data-stale="true"]')).not.toBeNull();
    expect(host.textContent).toContain("6 分前の値");
    expect(host.textContent).not.toContain("更新");
    expect(bar({ schema: 1, effort: "high" }).textContent).toContain("（古い値）");
  });

  it("出す項目が無ければ描かない（置き場の行に出すリポジトリだけでも描かない）", () => {
    expect(bar(null).innerHTML).toBe("");
    expect(bar({ schema: 1, workspace: { repository: "acme-app" } }).innerHTML).toBe("");
  });
});

describe("SessionStatusHint", () => {
  const hint = (status: LocalSessionStatus | null) => render(createElement(SessionStatusHint, { status, now: NOW })).host;

  it("使用率と、80% 以上の利用上限を文字で出す", () => {
    expect(hint(full()).textContent).toBe("コンテキスト 42%▲利用上限 5 時間 86%（注意）");
    expect(hint(limits(1, 95)).textContent).toContain("利用上限 7 日 95%（警告）");
  });

  it("古い値は色を付けずに「（古い値）」を添え、使用率が無ければ描かない", () => {
    const host = hint(full({ updated_at: ago(6 * 60_000) }));
    expect(host.textContent).toBe("コンテキスト 42%利用上限 5 時間 86%（古い値）");
    expect(host.querySelector('[data-level]:not([data-level="plain"])')).toBeNull();
    expect(hint(null).innerHTML).toBe("");
    expect(hint({ schema: 1, effort: "high" }).innerHTML).toBe("");
  });
});
