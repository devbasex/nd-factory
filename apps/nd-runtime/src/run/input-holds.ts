import type { InputResult, MachineInput } from "@nd-factory/contracts/machine-endpoint";

// 待たせている理由を、変わったときだけサーバーへ知らせる（docs/nd-factory/refusal-rules.md の「同じ理由は 1 回だけ出す」）

/** 入力ごとに、サーバーが記した待たせている理由（メモリ） */
export function createHeldReports() {
  const told = new Map<string, NonNullable<InputResult["held"]>["reason"]>();
  return {
    /** サーバーの今の値と違い、返す要る結果か */
    isNews: ({ state }: Pick<MachineInput, "state">, result: InputResult): boolean => result.state !== state || (state === "pending" && result.held?.reason !== told.get(result.input_id)),
    /** サーバーが受けた結果を覚える */
    note: ({ input_id, held }: InputResult): void => {
      if (held === undefined) told.delete(input_id);
      else told.set(input_id, held.reason);
    },
  };
}
export type HeldReports = ReturnType<typeof createHeldReports>;
