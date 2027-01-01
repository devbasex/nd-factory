import type { DevelopmentProgressCard } from "@nd-factory/contracts/development/progress";
import { afterEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { NO_SUBAGENTS, ToolCallCard } from "../src/screens/local/tool-view.tsx";
import { developmentProgressOf } from "../src/transcript/development-progress.ts";
import type { AssistantBlock, ToolResult } from "../src/transcript/types.ts";
import { render, unmountAll } from "./support/render.tsx";

// 開発への移行の進みのカード（docs/nd-factory/detail/development-start.md の「進みのカード」）

const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const [PROJECT, MACHINE, SESSION] = [id("prj", "a101"), id("mch", "b001"), id("ses", "d001")];
const REPOSITORY = "https://github.com/acme/sample";
const CARD: DevelopmentProgressCard = {
  card: "development_progress",
  at: "2026-01-02T03:04:00.000Z",
  rows: [
    { kind: "repository", state: "done", links: [{ to: "github", url: REPOSITORY, text: "acme/sample" }] },
    { kind: "project", state: "done", links: [{ to: "project", project_id: PROJECT, text: "見本のプロジェクト" }] },
    { kind: "documents", state: "merge", links: [{ to: "github", url: `${REPOSITORY}/pull/100`, text: "#100" }] },
    { kind: "ndf", state: "merge", links: [{ to: "github", url: `${REPOSITORY}/pull/1`, text: "#1" }] },
    { kind: "issues", state: "not_started", links: [] },
    { kind: "session", state: "running", links: [{ to: "session", machine_id: MACHINE, session_id: SESSION, text: "sample" }] },
    { kind: "plan", state: "started", links: [{ to: "session", machine_id: MACHINE, session_id: SESSION, text: "sample" }] },
  ],
};

function open(card: unknown = CARD, on = true) {
  const block: Extract<AssistantBlock, { type: "tool_use" }> = { type: "tool_use", id: "toolu_1", name: "Bash", input: {}, result: { isError: false, parts: [{ type: "text", text: JSON.stringify(card) }] }, resultAgentId: null };
  const { host } = render(
    <FeatureFlagsContext value={new Map([["development_start", on]])}>
      <ToolCallCard block={block} images={{ load: () => Promise.reject(new Error("読まない")) }} subagents={NO_SUBAGENTS} />
    </FeatureFlagsContext>,
  );
  const rows = [...host.querySelectorAll<HTMLElement>("[data-row]")];
  return { host, rows, row: (kind: string) => rows.find(({ dataset }) => dataset["row"] === kind)! };
}

afterEach(unmountAll);

describe("進みのカードの読み方", () => {
  const printed = (text: string, isError = false): ToolResult => ({ isError, parts: [{ type: "text", text }] });
  const LINE = JSON.stringify(CARD);

  it("後ろに別の出力が続いても読み、2 つあれば後ろのほうを読む", () => {
    const older = JSON.stringify({ ...CARD, at: "2026-01-01T00:00:00.000Z" });
    expect(developmentProgressOf(printed(`${older}\n${LINE}\n{"ok":true}\nexit=0\n`))).toEqual(CARD);
  });

  it("失敗した結果と、形の合わない行だけの結果は読まない", () => {
    expect(developmentProgressOf(printed(`${LINE}\nexit=1`, true))).toBeNull();
    expect(developmentProgressOf(printed(`${JSON.stringify({ ...CARD, rows: [] })}\n{"ok":true}\nexit=0`))).toBeNull();
  });
});

describe("進みのカード", () => {
  it("7 行を出し、人の操作を待つ行を先に、残りを進む順に並べる", () => {
    const { rows, row } = open();
    expect(rows.map(({ dataset }) => dataset["row"])).toEqual(["documents", "ndf", "repository", "project", "issues", "session", "plan"]);
    expect(row("documents").textContent).toContain("GitHub で Pull Request をマージしてください");
    expect(row("plan").textContent).toContain("開発が始まりました");
  });

  it("GitHub・プロジェクト・セッションと、その計画を開ける", () => {
    const { row } = open();
    const hrefs = (kind: string) => [...row(kind).querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs("repository")).toEqual([REPOSITORY]);
    expect(hrefs("ndf")).toEqual([`${REPOSITORY}/pull/1`]);
    expect(hrefs("project")[0]).toContain(PROJECT);
    expect(hrefs("issues")).toEqual([]);
    for (const kind of ["session", "plan"]) expect(hrefs(kind)).toEqual([`/m/${MACHINE}/c/${SESSION}/sessions/${SESSION}`]);
  });

  it("トグルが Off か、GitHub でない URL の入った結果なら、カードにせず、ツールの実行の行のまま出す", () => {
    expect(open(CARD, false).rows).toEqual([]);
    const spoofed = CARD.rows.map((row) => (row.kind === "repository" ? { ...row, links: [{ to: "github", url: "https://example.com/acme/sample", text: "acme/sample" }] } : row));
    const { host, rows } = open({ ...CARD, rows: spoofed });
    expect(rows).toEqual([]);
    expect(host.querySelector('[data-tool="Bash"]')).not.toBeNull();
  });
});
