import type { InputResult, MachineInput } from "@nd-factory/contracts/machine-endpoint";

// 待たせている理由を、変わったときだけサーバーへ知らせる（docs/nd-factory/refusal-rules.md の「同じ理由は 1 回だけ出す」）

/** 入力ごとに、サーバーが記した待たせている理由（メモリ） */
export function createHeldReports() {
  const told = new Map<string, NonNullable<InputResult["held"]>>();
  return {
    /** サーバーの今の値と違い、返す要る結果か */
    isNews: ({ state }: Pick<MachineInput, "state">, result: InputResult): boolean => result.state !== state || (state === "pending" && result.held?.reason !== told.get(result.input_id)?.reason),
    /** サーバーが受けた結果を覚える */
    note: ({ input_id, held }: InputResult): void => {
      if (held === undefined) told.delete(input_id);
      else told.set(input_id, held);
    },
    /** サーバーが記した、待たせている理由。無ければ undefined */
    toldOf: (inputId: string): InputResult["held"] => told.get(inputId),
    /** 終わった入力を忘れる */
    forget: (inputId: string): void => void told.delete(inputId),
  };
}
export type HeldReports = ReturnType<typeof createHeldReports>;
