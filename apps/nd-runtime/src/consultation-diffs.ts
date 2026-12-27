import type { ConsultationDiff } from "@nd-factory/contracts/rows/local";
import { createSessionSender } from "./session-sender.ts";

// 相談の、push していない差分（docs/nd-factory/detail/work-repository.md の「書く前の差分」）の送り手。差分はセッションの管理（session-manager/consultations.ts）が
// 相談の作業場所から作り、ここでは変わったものだけを、相談 1 つずつ API へ送る。本文とパスはログにも記録にも出さない

/** 送る差分の控え。相談ごとに、最後に読んだ差分と、最後に送り終えた差分を持つ（メモリ。起こし直した後に 1 回は送る。同じ中身でもサーバーは上書きするだけ） */
export function createDiffSender() {
  return createSessionSender("diff", (diff: ConsultationDiff | null): string => JSON.stringify(diff));
}
