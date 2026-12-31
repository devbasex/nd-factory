import type { HeartbeatRefusal } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_REFUSALS_MAX, type SessionRefusal } from "@nd-factory/contracts/rows/local";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { readContainers } from "./consultations.ts";
import { patched, readContainer } from "./containers.ts";

// nd ランタイムが会話へ知らせた断りを、セッションのコンテナの行に残す（docs/nd-factory/refusal-rules.md の「理由を出す相手」、#3830）

/** 並んだ書き込みに外れたときに、読み直して書く回数 */
const WRITE_ATTEMPTS = 3;

const keyOf = ({ reason, next }: SessionRefusal): string => `${reason} ${next}`;

/** 届いた断りを足した後の値。同じ理由と次にすることは 1 つにまとめ、後に知らせた時刻を残す。変わらなければ null */
function merged(held: readonly SessionRefusal[], reports: readonly SessionRefusal[]): SessionRefusal[] | null {
  const all = [...held, ...reports].sort((a, b) => Date.parse(a.told_at) - Date.parse(b.told_at));
  const last = new Map(all.map((one) => [keyOf(one), one]));
  const next = all.filter((one) => last.get(keyOf(one)) === one).slice(-SESSION_REFUSALS_MAX);
  const isSame = next.length === held.length && next.every((one, at) => keyOf(one) === keyOf(held[at]!) && one.told_at === held[at]!.told_at);
  return isSame ? null : next;
}

/** ハートビートの断りを行に書く。このマシンにあるセッションの分だけを受ける */
export async function refusalsHeartbeat(db: Db, machineId: string, reports: readonly HeartbeatRefusal[], nowMs: number): Promise<void> {
  if (reports.length === 0) return;
  for (const { session_id } of await readContainers(db, machineId)) {
    const own = reports.filter((report) => report.session_id === session_id).map(({ reason, next, told_at }): SessionRefusal => ({ reason, next, told_at }));
    if (own.length === 0) continue;
    // nd ランタイムは 2xx を受けると送り直さないので、並んだ書き込みに外れたら、ここで読み直して書く
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const row = await readContainer(db, machineId, session_id);
      const refusals = row === null ? null : merged(row.refusals ?? [], own);
      if (row === null || refusals === null || (await writeAtomically(db, [patched(row, { refusals }, new Date(nowMs).toISOString())])).ok) break;
    }
  }
}
