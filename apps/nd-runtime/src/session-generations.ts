import { SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { RuntimeState } from "./state.ts";

type Kept = NonNullable<RuntimeState["session_generations"]>;

/**
 * セッションの今の世代。世代は指示にだけ載って届くので、最後に受けた指示の値を覚え、起こし直しても引けるよう状態ディレクトリへ残す。
 * 覚える数は、1 台のセッションの上限までにする
 */
export function createSessionGenerations(initial: Kept) {
  const known = new Map(initial.map(({ session_id, generation }) => [session_id, generation]));
  return {
    /** 受けた指示の世代を覚える。変わったら真 */
    note(instructions: readonly Pick<SessionInstruction, "session_id" | "generation">[]): boolean {
      let changed = false;
      for (const { session_id, generation } of instructions) {
        if ((known.get(session_id) ?? 0) >= generation) continue;
        // 入れ直して、最後に指示を受けた順に並べる
        known.delete(session_id);
        known.set(session_id, generation);
        changed = true;
      }
      for (const oldest of [...known.keys()].slice(0, Math.max(0, known.size - SESSION_CONTAINERS_MAX))) known.delete(oldest);
      return changed;
    },
    /** 分からなければ null（この記録を持たない版の nd ランタイムで始め、その後に指示を受けていない） */
    of: (sessionId: string): number | null => known.get(sessionId) ?? null,
    records: (): Kept => [...known].map(([session_id, generation]) => ({ session_id, generation })),
  };
}
