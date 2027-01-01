import { type SessionReport, sessionReport } from "@nd-factory/contracts/machine-endpoint";
import { idOf } from "@nd-factory/contracts/ids";
import { z } from "zod";
import type { ContainerState } from "../container-state.ts";
import type { SessionManagerDeps } from "../session-containers.ts";

// 起き直した後に続きから始めるための、指示の状態（docs/nd-factory/detail/session-container-operations.md の「指示の状態の引き継ぎ」）。
// 残すのはコンテナの部分だけで、本体は状態を残さずに動く

const generation = z.int().min(1);
const instructionRecord = z.strictObject({
  /** セッションごとの、最後に受けた指示の世代 */
  generations: z.record(z.string(), generation),
  /** 受けて、まだ終えていない指示。begun は、手順を始めたか */
  underway: z.array(z.strictObject({ session_id: idOf("ses"), generation, begun: z.boolean() })),
  /** まだ送っていない知らせ */
  reports: z.array(sessionReport),
});
type InstructionRecord = z.output<typeof instructionRecord>;
const INSTRUCTIONS = { name: "instructions", schema: instructionRecord };

export type InstructionState = {
  /** 起き直す前の状態。無いか読めなければ空 */
  readonly before: InstructionRecord;
  /** 今の状態を裏で書く。書いている間に重なったら、最後のものだけを続けて書く。書けなければ記録に残し、投げない */
  save(record: InstructionRecord): void;
  /** 書き終えるまで待つ */
  settled(): Promise<void>;
};

/**
 * 知らせから、コマンドの出力から取った文を落とす。渡したシークレットや証明の値が混ざりうるので、伏せてあってもファイルには書かない。
 * 起き直す前に送れなかった知らせは、失敗の種類だけが届く
 */
function withoutOutput(report: SessionReport): SessionReport {
  switch (report.kind) {
    case "failed":
      return { ...report, problem: { ...report.problem, text: "" } };
    case "handed":
      return { ...report, problem: report.problem === null ? null : { ...report.problem, text: "" } };
    case "running":
      return { ...report, ...(report.project_image === undefined ? {} : { project_image: { ...report.project_image, text: "" } }), ...(report.docker_problem === undefined ? {} : { docker_problem: "" }) };
    default:
      return report;
  }
}

/** 指示の状態を、コンテナの部分の置き場から読み、書けるようにする */
export async function openInstructionState(state: ContainerState, onProblem: SessionManagerDeps["onProblem"]): Promise<InstructionState> {
  const before = (await state.read(INSTRUCTIONS)) ?? { generations: {}, underway: [], reports: [] };
  let next: InstructionRecord | null = null;
  let writing: Promise<void> | null = null;

  const drain = async (): Promise<void> => {
    while (next !== null) {
      const record = next;
      next = null;
      await state.write(INSTRUCTIONS, record).catch(() => onProblem("instruction_state_not_saved"));
    }
    writing = null;
  };
  return {
    before,
    save: (record) => {
      next = { ...record, reports: record.reports.map(withoutOutput) };
      writing ??= drain();
    },
    settled: async () => {
      await writing;
    },
  };
}
