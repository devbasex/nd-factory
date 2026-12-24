// @vitest-environment jsdom
import { createElement } from "react";
import { LOCAL_STATUS_STALE_SECONDS, type LocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { afterEach, describe, expect, it } from "vitest";
import { statusCells } from "../src/screens/local/session-status.ts";
import { SessionStatusBar } from "../src/screens/local/session-status-view.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// 手元の会話の status の並べ方・しきい値・古さ（#399 の受け入れ条件 12、設計書の決定 22）

const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const STALE_MS = LOCAL_STATUS_STALE_SECONDS * 1000;

const full = (over: Partial<LocalSessionStatus> = {}): LocalSessionStatus => ({
  schema: 1,
  updated_at: ago(60_000),
  model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
  effort: "high",
  context: { used_tokens: 85800, used_percentage: 42.9, window_size: 200000 },
  usd_metered: 1.837,
  rate_limits: { five_hour_used_percentage: 86.2, seven_day_used_percentage: 41 },
  claude_code_version: "2.1.0",
  workspace: { repository: "acme-app", branch: "main" },
  account_label: "acme-dev",
  ...over,
});
const contextOnly = (used: number): LocalSessionStatus => ({ schema: 1, updated_at: ago(0), context: { used_tokens: 252000, used_percentage: used } });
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
      "context:85k:plain",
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
    expect(statusCells(contextOnly(used), NOW).cells[0]).toEqual({ id: "context", text: "252k", tone });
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
    expect(statusCells({ schema: 1, updated_at: ago(0), context: { used_percentage: 42 } }, NOW).cells.map((c) => c.id)).toEqual(["updated"]);
    expect(statusCells(limits(-1, 100.1, { usd_metered: -1, effort: "" }), NOW).cells.map((c) => c.id)).toEqual(["model", "context", "updated", "workspace", "version", "account"]);
    expect(statusCells(full({ workspace: { branch: "main" } }), NOW).cells.find((c) => c.id === "workspace")?.text).toBe("main");
  });

  it("token の量を送らない古い nd ランタイムの値は、使用率とウィンドウの大きさから量を出す", () => {
    expect(brief(statusCells({ schema: 1, updated_at: ago(0), context: { used_percentage: 85, window_size: 400000 } }, NOW).cells)).toEqual(["context:340k:note", `updated:${ago(0)}:plain`]);
  });

  it("運用上限に達したことは、値が古くなっても分かる。判断開始の値を過ぎた注意は、古ければ付けない", () => {
    const at = (used_tokens: number, updated_at: string) => statusCells({ schema: 1, updated_at, context: { used_tokens, used_percentage: 30, decide_from: 120_000, limit: 150_000 } }, NOW).cells[0];
    expect([at(130_000, ago(0)), at(130_000, ago(STALE_MS + 1))].map((cell) => cell?.tone)).toEqual(["note", "plain"]);
    expect([at(160_000, ago(0)), at(160_000, ago(STALE_MS + 1))].map((cell) => cell?.tone)).toEqual(["reached", "reached"]);
  });

  it("status が無ければ空", () => {
    expect(statusCells(null, NOW)).toEqual({ cells: [], stale: false });
  });

  it("会話の NDF のバージョンを Claude Code のバージョンの次に置き、status が無ければ NDF のためだけに行を足さない（#1570）", () => {
    expect(statusCells(full(), NOW, "12.4.29").cells.map((c) => c.id).slice(-3)).toEqual(["version", "ndf", "account"]);
    expect(statusCells(null, NOW, "12.4.29")).toEqual({ cells: [], stale: false });
    expect(statusCells(full(), NOW, null).cells.some((c) => c.id === "ndf")).toBe(false);
  });
});

describe("SessionStatusBar", () => {
  const bar = (status: LocalSessionStatus | null) => render(createElement(SessionStatusBar, { status, now: NOW })).host;
  const foldedCells = (host: HTMLElement) => [...host.querySelectorAll('[data-folded="true"] [data-cell]')].map((e) => e.getAttribute("data-cell"));

  it("値を並びの順に文字で出し、注意と警告も文字で分かり、effort・費用・注意でない利用上限・更新の時刻・版・アカウントは「詳しく」を押すと開く", () => {
    const host = bar(full({ context: { used_tokens: 1_250_000, used_percentage: 96 } }));
    expect([...host.querySelectorAll("[data-cell]")].map((e) => e.textContent)).toEqual([
      "Opus 5.5",
      "▲コンテキスト 1.2M（警告）",
      "▲5 時間 86%（注意）",
      "effort high",
      "$1.84",
      "7 日 41%",
      "1 分前に更新",
      "Claude Code 2.1.0",
      "アカウント acme-dev",
    ]);
    expect(foldedCells(host)).toEqual(["effort", "cost", "limit_7d", "updated", "version", "account"]);
    expect(host.querySelector(".nd-status")?.getAttribute("data-open")).toBe("false");
    click(buttonNamed(host, "詳しく"));
    expect(host.querySelector(".nd-status")?.getAttribute("data-open")).toBe("true");
    expect(buttonNamed(host, "詳しく")?.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector("[data-stale]")?.getAttribute("data-stale")).toBe("false");
  });

  it("会話の NDF のバージョンは「詳しく」の中に出す（#1570）", () => {
    const host = render(createElement(SessionStatusBar, { status: full(), now: NOW, ndf: "12.4.29" })).host;
    expect(host.querySelector('[data-folded="true"] [data-cell="ndf"]')?.textContent).toBe("NDF 12.4.29");
  });

  it("費用の無い（月額固定の）セッションでは、「詳しく」を開いてもドルが出ない（#884）", () => {
    const { usd_metered: _omitted, ...flat } = full();
    const host = bar(flat);
    click(buttonNamed(host, "詳しく"));
    expect(host.querySelector('[data-cell="cost"]')).toBeNull();
    expect(host.textContent).not.toContain("$");
  });

  it.each([
    [79, 79, ["limit_5h", "limit_7d"]],
    [80, 79, ["limit_7d"]],
    [79, 95, ["limit_5h"]],
  ])("5 時間 %d%・7 日 %d% では、80% に届かない利用上限だけを「詳しく」に入れる", (five, seven, folded) => {
    expect(foldedCells(bar(limits(five, seven))).filter((id) => id?.startsWith("limit"))).toEqual(folded);
  });

  it("5 分を過ぎた値は弱めて「6 分前の値」を添える。時刻が無ければ「古い値」と出す", () => {
    const host = bar(full({ updated_at: ago(6 * 60_000) }));
    expect(host.querySelector('[data-stale="true"]')).not.toBeNull();
    expect(host.textContent).toContain("6 分前の値");
    expect(host.textContent).not.toContain("更新");
    expect(host.querySelector('[data-cell="updated"]')?.closest("[data-folded]")?.getAttribute("data-folded")).toBe("false");
    expect(bar({ schema: 1, effort: "high" }).textContent).toContain("（古い値）");
  });

  it("出す項目が無ければ描かない（置き場の行に出すリポジトリだけでも描かない）", () => {
    expect(bar(null).innerHTML).toBe("");
    expect(bar({ schema: 1, workspace: { repository: "acme-app" } }).innerHTML).toBe("");
  });
});
