import type { ConsultationDiff } from "@nd-factory/contracts/rows/local";

// 相談の、push していない差分（docs/nd-factory/detail/work-repository.md の「書く前の差分」）の送り手。差分はセッションの管理（session-containers.ts）が
// 相談の作業場所から作り、ここでは変わったものだけを、相談 1 つずつ API へ送る。本文とパスはログにも記録にも出さない

type DiffsRequest = { readonly session_id: string; readonly diff: ConsultationDiff | null };

/** 送る差分の控え。相談ごとに、最後に読んだ差分と、最後に送り終えた差分を持つ（メモリ。起こし直した後に 1 回は送る。同じ中身でもサーバーは上書きするだけ） */
export function createDiffSender() {
  const latest = new Map<string, ConsultationDiff | null>();
  const sent = new Map<string, string>();
  const keyOf = (diff: ConsultationDiff | null): string => JSON.stringify(diff);
  return {
    /** 読んだ差分を覚える。前に読んだものから変わったら真 */
    update: (sessionId: string, diff: ConsultationDiff | null): boolean => {
      const before = latest.get(sessionId);
      latest.set(sessionId, diff);
      return before === undefined || keyOf(before) !== keyOf(diff);
    },
    /** 次に送る要求。送っていない変わりが無ければ null */
    next: (): DiffsRequest | null => {
      for (const [session_id, diff] of latest) if (sent.get(session_id) !== keyOf(diff)) return { session_id, diff };
      return null;
    },
    /** 送り終えた（サーバーが受けたか、閉じたと返した） */
    sent: (request: DiffsRequest): void => {
      sent.set(request.session_id, keyOf(request.diff));
    },
    /** 無くなったセッションの控えを捨てる */
    keep: (sessionIds: ReadonlySet<string>): void => {
      for (const id of [...latest.keys()]) if (!sessionIds.has(id)) latest.delete(id);
      for (const id of [...sent.keys()]) if (!sessionIds.has(id)) sent.delete(id);
    },
  };
}
