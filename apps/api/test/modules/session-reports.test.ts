import type { SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_PROBLEM_TEXT_MAX, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { MCH, PRJ, SES, world } from "./world.ts";

// nd ランタイムの知らせを行に写す所の現状固定（#3377）。知らせごとの分かれ道のうち、フロントの操作から始めるテスト（containers・handovers・consultations）に無いもの

const AT = "2026-01-01T00:00:00.000Z";
const setup = (over: Partial<SessionContainerRow>) => {
  const w = world();
  w.session(over);
  const report = (said: object) => sessionReportsCreate(w.db, MCH, [{ session_id: SES, generation: 1, ...said } as SessionReport], w.now.ms);
  const row = () => w.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` }) as unknown as SessionContainerRow;
  return { ...w, report, row };
};
const PROBLEM = { code: "push_failed", text: "前の失敗" } as const;
const HANDOVER = { project_id: PRJ, repository: "acme/Web", private: true, count: 1, state: "creating", urls: [], problem: null } as unknown as NonNullable<SessionContainerRow["handover"]>;

describe("現状固定: 相手の記録が行に無い知らせ", () => {
  it.each([
    ["push", { kind: "pushed" }],
    ["hand", { kind: "handed", urls: [], problem: null }],
    ["run", { kind: "run_started" }],
  ] as const)("指示 %s の結果を受けても、写す相手が行に無ければ何も書かない", async (instruction, said) => {
    const at = setup({ instruction });
    const before = at.row();
    expect(await at.report(said)).toEqual(["closed"]);
    expect(at.row()).toEqual(before);
  });
});

describe("現状固定: 済んだ知らせで残すものと消すもの", () => {
  it("push が済んだら、前の失敗の理由を消し、コミットは残す", async () => {
    const at = setup({ instruction: "push", push: { commit: "b".repeat(40), state: "failed", problem: PROBLEM } as SessionContainerRow["push"] });
    expect(await at.report({ kind: "pushed" })).toEqual(["recorded"]);
    expect(at.row()).toMatchObject({ instruction: null, push: { commit: "b".repeat(40), state: "pushed", problem: null } });
  });

  it("続きを始めたら、前の失敗の理由を消し、始めた時刻に替える", async () => {
    const at = setup({ instruction: "run", continued_run: { issue: 567, run_updated_at: AT, run_step: "merge", run_reason: null, state: "failed", problem: PROBLEM, at: AT } as unknown as SessionContainerRow["continued_run"] });
    expect(await at.report({ kind: "run_started" })).toEqual(["recorded"]);
    expect(at.row()).toMatchObject({ instruction: null, continued_run: { issue: 567, state: "started", problem: null, at: new Date(at.now.ms).toISOString() } });
  });

  it("渡した結果を受けたら、渡す文を行に残さない", async () => {
    const at = setup({ instruction: "hand", handover: { ...HANDOVER, texts: { issues: [{ title: "題", body: "本文" }], mvv: null } } as SessionContainerRow["handover"] });
    expect(await at.report({ kind: "handed", urls: ["https://github.com/acme/Web/issues/41"], problem: null })).toEqual(["recorded"]);
    expect(at.row().handover).toEqual({ ...HANDOVER, state: "created", urls: ["https://github.com/acme/Web/issues/41"] });
  });

  it.each([
    ["秘密の形を含む文は、文ごと伏せる", `push できない ${"ghp_"}${"x".repeat(36)}`, "[redacted]"],
    ["長い文は、決めた長さで切る", "あ".repeat(SESSION_PROBLEM_TEXT_MAX + 1), "あ".repeat(SESSION_PROBLEM_TEXT_MAX)],
  ])("渡せなかった理由: %s", async (_what, text, kept) => {
    const at = setup({ instruction: "hand", handover: HANDOVER });
    await at.report({ kind: "handed", urls: [], problem: { code: "hand_failed", text } });
    expect(at.row().handover).toMatchObject({ state: "failed", problem: { code: "hand_failed", text: kept } });
  });
});
