import type { DevelopmentProgressCard } from "@nd-factory/contracts/development/progress";
import { afterEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { NO_SUBAGENTS, ToolCallCard } from "../src/screens/local/tool-view.tsx";
import type { AssistantBlock } from "../src/transcript/types.ts";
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
